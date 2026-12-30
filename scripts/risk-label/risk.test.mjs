import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDiff, cleanDescription, labelChanges, parseCriteria, parseDecision, summary } from './risk.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const labeled = (name, login) => ({ event: 'labeled', label: { name }, actor: { login } });
const bot = 'github-actions[bot]';

const criteriaFile = `# Risk criteria

For people.

## How to judge

Judge the harm.

## risk:low

Little harm.

## risk:medium

Limited.

## risk:high

Costs money.
`;

test('the criteria are read by heading', () => {
	assert.deepEqual(parseCriteria(criteriaFile), {
		instructions: 'Judge the harm.',
		levels: { low: 'Little harm.', medium: 'Limited.', high: 'Costs money.' },
	});
});

test('a missing criteria section is named in the error', () => {
	assert.throws(() => parseCriteria('## How to judge\nx\n## risk:low\nx\n## risk:high\nx'), /risk:medium/);
});

test("the description loses other tools' verdicts and keeps the evidence", () => {
	const body = [
		'<!-- factory:kamino -->',
		'**Smoke (api):** 5 verified, 0 not verified',
		'**Risk:** Low. Two-way door.',
		'**Blast Radius:** one caller',
		'<!-- greptile_comment -->',
		'Confidence Score: 5/5',
		'<!-- /greptile_comment -->',
		'Resolves AIE-1',
	].join('\n');

	assert.equal(
		cleanDescription(body),
		'**Smoke (api):** 5 verified, 0 not verified\n\n**Blast Radius:** one caller\n\nResolves AIE-1'
	);
	assert.equal(cleanDescription(null), '');
	assert.match(cleanDescription('<!-- greptile_comment -->\n12 tests pass'), /12 tests pass/);
});

test('the diff leaves out generated files and marks what is cut off', () => {
	const files = buildDiff([
		{ filename: 'app/A.php', status: 'modified', patch: '+a' },
		{ filename: 'composer.lock', status: 'modified', patch: '+lock' },
		{ filename: 'logo.png', status: 'added' },
		{ filename: 'app/Big.php', status: 'renamed', previous_filename: 'app/Old.php', patch: 'x'.repeat(30_000) },
	]);

	assert.deepEqual(files[0], { path: 'app/A.php', status: 'modified', diff: '+a' });
	assert.equal(files[1].diff, undefined);
	assert.match(files[2].note, /no diff/);
	assert.equal(files[3].diff.length, 20_000);
	assert.equal(files[3].previousPath, 'app/Old.php');
	assert.match(files[3].note, /cut off/);
});

test('the diff stays within its total size', () => {
	const files = Array.from({ length: 15 }, (_, i) => ({
		filename: `app/${i}.php`,
		status: 'modified',
		patch: 'x'.repeat(20_000),
	}));
	const shown = buildDiff(files);

	assert.equal(
		shown.reduce((total, { diff }) => total + diff.length, 0),
		200_000
	);
	assert.match(shown[14].note, /cut off/);
});

test('only the three levels are accepted', () => {
	const answer = (choice) => ({ answers: { risk: { type: 'choice', choice } } });

	assert.equal(parseDecision(answer('high')).level, 'high');
	assert.throws(() => parseDecision(answer('none')));
	assert.throws(() => parseDecision({}));
});

test('a first run adds the label', () => {
	assert.deepEqual(labelChanges({ level: 'low', labels: ['bug'], events: [] }), {
		add: ['risk:low'],
		remove: [],
		keptByPerson: [],
	});
});

test('a later run replaces its own label', () => {
	const changes = labelChanges({ level: 'high', labels: ['risk:low'], events: [labeled('risk:low', bot)] });

	assert.deepEqual(changes, { add: ['risk:high'], remove: ['risk:low'], keptByPerson: [] });
});

test('the same level changes nothing', () => {
	const changes = labelChanges({ level: 'low', labels: ['risk:low'], events: [labeled('risk:low', bot)] });

	assert.deepEqual([changes.add, changes.remove], [[], []]);
});

test("a person's label stays and replaces the one from the check", () => {
	const changes = labelChanges({
		level: 'low',
		labels: ['risk:low', 'risk:high'],
		events: [labeled('risk:low', bot), labeled('risk:high', 'someone')],
	});

	assert.deepEqual(changes, { add: [], remove: ['risk:low'], keptByPerson: ['risk:high'] });
});

test('only the last person or bot to set a label counts', () => {
	const events = [labeled('risk:low', 'someone'), labeled('risk:low', bot)];

	assert.deepEqual(labelChanges({ level: 'medium', labels: ['risk:low'], events }).add, ['risk:medium']);
});

test('the summary renders model text as plain text', () => {
	const text = summary({
		level: 'low',
		probabilities: { low: 0.9, medium: 0.08, high: 0.02 },
		explanation: {
			change: '<img src=x> ![a](https://example.com/a.png)\n## Fake',
			evidence: 'none',
			blast_radius: 'none',
		},
		models: { explain: 'a', decide: 'b' },
		costs: { explain: 0.0123 },
	});

	assert.match(text, /low 90%, medium 8%, high 2%/);
	assert.doesNotMatch(text, /<img|!\[|https:\/\/|\n## Fake/);
});

const run = async ({ command, env = {}, routes }) => {
	const calls = [];
	const server = createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		const { pathname } = new URL(req.url, 'http://localhost');
		calls.push({ method: req.method, pathname, body: body && JSON.parse(body), auth: req.headers.authorization });
		const reply = routes[`${req.method} ${pathname}`];
		const { status = 200, json = [], drop } = (typeof reply === 'function' ? reply() : reply) ?? { status: 404 };
		if (drop) return req.socket.destroy();
		res.writeHead(status, { 'content-type': 'application/json' }).end(status < 400 ? JSON.stringify(json) : '');
	}).listen(0);
	await once(server, 'listening');
	const url = `http://localhost:${server.address().port}`;
	const output = path.join(mkdtempSync(path.join(tmpdir(), 'risk-')), 'out');
	const criteria = `${output}-criteria.md`;
	writeFileSync(output, '');
	writeFileSync(criteria, criteriaFile);
	const result = await new Promise((resolve) =>
		execFile(
			process.execPath,
			['scripts/risk-label/index.mjs', command],
			{
				cwd: root,
				env: {
					PATH: process.env.PATH,
					PR_NUMBER: '7',
					GITHUB_API_URL: url,
					GITHUB_REPOSITORY: 'o/r',
					GITHUB_TOKEN: 'gh',
					GITHUB_OUTPUT: output,
					GITHUB_STEP_SUMMARY: `${output}.md`,
					OPENROUTER_API_URL: `${url}/or`,
					EXPLAIN_MODEL: 'llm',
					DECIDE_MODEL: 'decider',
					CRITERIA_FILE: criteria,
					...env,
				},
			},
			(error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })
		)
	);
	server.close();

	return { ...result, calls, output: readFileSync(output, 'utf8'), report: `${output}.md` };
};

const explanation = { change: 'Fixes a label.', evidence: '2 verified.', blast_radius: 'One caller.' };
const assessRoutes = {
	'GET /repos/o/r/pulls/7': { json: { title: 'Fix', body: 'Text' } },
	'GET /repos/o/r/pulls/7/files': { json: [{ filename: 'a.php', status: 'modified', patch: '+a' }] },
	'POST /or/chat/completions': {
		json: { model: 'llm-v2', choices: [{ message: { content: JSON.stringify(explanation) } }], usage: { cost: 0.001 } },
	},
	'POST /or/decisions': { json: { answers: { risk: { type: 'choice', choice: 'low' } }, usage: { cost: 0.0001 } } },
};

test('assess gives the decision model the explanation and nothing else', async () => {
	const { code, calls, output } = await run({
		command: 'assess',
		env: { OPENROUTER_API_KEY: 'or' },
		routes: assessRoutes,
	});
	const decision = calls.find(({ pathname }) => pathname === '/or/decisions');

	assert.equal(code, 0);
	assert.equal(output, 'level=low\n');
	assert.deepEqual(decision.body.state, explanation);
	assert.deepEqual(Object.keys(decision.body.questions.risk.criteria), ['low', 'medium', 'high']);
	assert.ok(calls.every(({ pathname, auth }) => auth === (pathname.startsWith('/or/') ? 'Bearer or' : 'Bearer gh')));
});

test('the summary names the model that answered, or the requested one when the answer has no name', async () => {
	const { report } = await run({ command: 'assess', env: { OPENROUTER_API_KEY: 'or' }, routes: assessRoutes });

	assert.match(
		readFileSync(report, 'utf8'),
		/Explained by llm-v2 \(\$0\.001000\), decided by decider \(\$0\.000100\)\./
	);
});

test('the log shows the summary while GitHub ignores commands in it', async () => {
	const { report, stdout } = await run({ command: 'assess', env: { OPENROUTER_API_KEY: 'or' }, routes: assessRoutes });
	const [, token, text] = stdout.match(/^::stop-commands::(\S+)\n([\s\S]*)\n::\1::$/m);

	assert.ok(token.length > 30);
	assert.equal(text, readFileSync(report, 'utf8'));
});

test('assess without a key sets no level and does not fail', async () => {
	const { code, calls, output, stdout } = await run({ command: 'assess', routes: assessRoutes });

	assert.deepEqual([code, calls.length, output], [0, 0, '']);
	assert.match(stdout, /::notice::/);
});

test('assess tries again after a server error', async () => {
	let attempts = 0;
	const { code } = await run({
		command: 'assess',
		env: { OPENROUTER_API_KEY: 'or' },
		routes: {
			...assessRoutes,
			'POST /or/decisions': () => (attempts++ === 0 ? { status: 503 } : assessRoutes['POST /or/decisions']),
		},
	});

	assert.deepEqual([code, attempts], [0, 2]);
});

test('assess tries again when OpenRouter reports a failure in a 200 response', async () => {
	let attempts = 0;
	const failure = { json: { error: { code: 502, message: 'Provider overloaded' } } };
	const { code } = await run({
		command: 'assess',
		env: { OPENROUTER_API_KEY: 'or' },
		routes: {
			...assessRoutes,
			'POST /or/chat/completions': () => (attempts++ === 0 ? failure : assessRoutes['POST /or/chat/completions']),
		},
	});

	assert.deepEqual([code, attempts], [0, 2]);
});

test('assess tries again after a dropped connection', async () => {
	let attempts = 0;
	const { code } = await run({
		command: 'assess',
		env: { OPENROUTER_API_KEY: 'or' },
		routes: {
			...assessRoutes,
			'POST /or/decisions': () => (attempts++ === 0 ? { drop: true } : assessRoutes['POST /or/decisions']),
		},
	});

	assert.deepEqual([code, attempts], [0, 2]);
});

test('a label that is already gone does not fail the run', async () => {
	const { code } = await run({
		command: 'label',
		env: { LEVEL: 'high' },
		routes: {
			'GET /repos/o/r/issues/7/labels': { json: [{ name: 'risk:low' }] },
			'GET /repos/o/r/issues/7/events': { json: [labeled('risk:low', bot)] },
			'POST /repos/o/r/issues/7/labels': {},
		},
	});

	assert.equal(code, 0);
});

test('assess fails without a level when the key is refused', async () => {
	const { code, output } = await run({
		command: 'assess',
		env: { OPENROUTER_API_KEY: 'or' },
		routes: { ...assessRoutes, 'POST /or/chat/completions': { status: 401 } },
	});

	assert.deepEqual([code, output], [1, '']);
});

test('label adds the new label before it removes the old one', async () => {
	const { code, calls } = await run({
		command: 'label',
		env: { LEVEL: 'high' },
		routes: {
			'GET /repos/o/r/issues/7/labels': { json: [{ name: 'risk:low' }, { name: 'bug' }] },
			'GET /repos/o/r/issues/7/events': { json: [labeled('risk:low', bot)] },
			'POST /repos/o/r/issues/7/labels': {},
			'DELETE /repos/o/r/issues/7/labels/risk%3Alow': {},
		},
	});
	const writes = calls.filter(({ method }) => method !== 'GET');

	assert.equal(code, 0);
	assert.deepEqual(
		writes.map(({ method }) => method),
		['POST', 'DELETE']
	);
	assert.deepEqual(writes[0].body, { labels: ['risk:high'] });
});

test('label refuses anything but the three levels', async () => {
	const { code, calls } = await run({ command: 'label', env: { LEVEL: 'low\nx' }, routes: {} });

	assert.deepEqual([code, calls.length], [1, 0]);
});
