import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import {
	LEVELS,
	decisionRequest,
	explanationRequest,
	labelChanges,
	parseCriteria,
	parseDecision,
	parseExplanation,
	summary,
} from './risk.mjs';

const RETRY_DELAYS = [2_000, 10_000];
const env = process.env;

const attempt = async (url, { token, method, body }) => {
	const response = await fetch(url, {
		method,
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(120_000),
	});
	const text = await response.text();

	if (!response.ok) {
		return { status: response.status, error: text };
	}

	const json = text ? JSON.parse(text) : null;
	// OpenRouter can report a provider's failure in a 200 response.
	const failure = json?.error ?? json?.choices?.[0]?.error;

	return failure ? { status: Number(failure.code) || 500, error: failure.message } : { status: 200, json };
};

const request = async (url, { token, method = 'GET', body, ignore = [] }, delays = RETRY_DELAYS) => {
	const { status, json, error } = await attempt(url, { token, method, body }).catch((reason) => ({
		status: 503,
		error: reason.cause?.message ?? reason.message,
	}));

	if (status === 200 || ignore.includes(status)) {
		return json;
	}

	if ((status === 429 || status >= 500) && delays.length > 0) {
		await new Promise((resolve) => setTimeout(resolve, delays[0]));

		return request(url, { token, method, body, ignore }, delays.slice(1));
	}

	throw new Error(`${method} ${new URL(url).pathname} failed with ${status}: ${error}`);
};

const github = (path, options = {}) =>
	request(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}${path}`, { token: env.GITHUB_TOKEN, ...options });

const githubList = async (path, page = 1) => {
	const items = await github(`${path}?per_page=100&page=${page}`);

	return items.length < 100 ? items : [...items, ...(await githubList(path, page + 1))];
};

const openRouter = (path, body) =>
	request(`${env.OPENROUTER_API_URL}${path}`, { token: env.OPENROUTER_API_KEY, method: 'POST', body });

/** Prints text from a model. GitHub ignores workflow commands in it until the token comes back. */
const logText = (text) => {
	const token = randomUUID();

	console.log(`::stop-commands::${token}\n${text}\n::${token}::`);
};

const assess = async (number) => {
	if (!env.OPENROUTER_API_KEY) {
		console.log('::notice::No risk label: the secret OPENROUTER_API_KEY is not available to this run.');

		return;
	}

	const models = { explain: env.EXPLAIN_MODEL, decide: env.DECIDE_MODEL };
	const criteria = parseCriteria(readFileSync(env.CRITERIA_FILE, 'utf8'));
	const [pull, files] = await Promise.all([github(`/pulls/${number}`), githubList(`/pulls/${number}/files`)]);

	const explained = await openRouter(
		'/chat/completions',
		explanationRequest({ model: models.explain, pull, files, criteria })
	);
	const explanation = parseExplanation(explained);
	const decided = await openRouter('/decisions', decisionRequest({ model: models.decide, explanation, criteria }));
	const { level, probabilities } = parseDecision(decided);
	const costs = { explain: explained.usage?.cost, decide: decided.usage?.cost };

	// A "latest" name moves to newer models, so show the ones that answered.
	const used = { explain: explained.model ?? models.explain, decide: decided.model ?? models.decide };

	const report = summary({ level, probabilities, explanation, models: used, costs });

	appendFileSync(env.GITHUB_STEP_SUMMARY, report);
	logText(report);
	appendFileSync(env.GITHUB_OUTPUT, `level=${level}\n`);
	console.log(`risk:${level}`);
};

const label = async (number) => {
	if (!LEVELS.includes(env.LEVEL)) {
		throw new Error(`Unknown risk level: ${env.LEVEL}`);
	}

	const [labels, events] = await Promise.all([
		githubList(`/issues/${number}/labels`),
		githubList(`/issues/${number}/events`),
	]);
	const changes = labelChanges({ level: env.LEVEL, labels: labels.map(({ name }) => name), events });

	if (changes.keptByPerson.length > 0) {
		console.log(`::notice::Kept ${changes.keptByPerson.join(', ')}, because a person set it.`);
	}

	if (changes.add.length > 0) {
		await github(`/issues/${number}/labels`, { method: 'POST', body: { labels: changes.add } });
	}

	for (const name of changes.remove) {
		await github(`/issues/${number}/labels/${encodeURIComponent(name)}`, { method: 'DELETE', ignore: [404] });
	}
};

const commands = { assess, label };
const command = commands[process.argv[2]];

if (!command || !/^\d+$/.test(env.PR_NUMBER ?? '')) {
	throw new Error('Usage: PR_NUMBER=<number> node scripts/risk-label/index.mjs <assess|label>');
}

await command(env.PR_NUMBER);
