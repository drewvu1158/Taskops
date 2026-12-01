import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandler, parseWorkflow, parseAdjustment, sanitizeWorkspace } from '../src/index.js';

const validWorkflow = {
  title: 'Prepare Renewable Energy Report',
  category: 'research',
  tools: ['Google Scholar', 'Zotero'],
  steps: [
    'Define the report scope and submission criteria',
    'Identify authoritative primary and secondary sources',
    'Collect evidence on major renewable energy technologies',
    'Compare findings and record complete citations',
    'Create an outline tied to the report requirements',
    'Draft the report using evidence from the selected sources',
    'Review claims, citations, structure, and formatting'
  ]
};

const groundedResult = {output:{message:{content:[
  {text:'Example lesson | Practice with worked examples.'},
  {citationsContent:{citations:[
    {location:{web:{url:'https://github.com/search?q=example'}}},
    {location:{web:{url:'https://example.edu/lesson'}}},
    {location:{web:{url:'https://example.edu/lesson'}}}
  ]}}
]}}};

function event(body) {
  return {
    httpMethod: 'POST',
    body: JSON.stringify(body),
    requestContext: { authorizer: { sub: 'user-123' } }
  };
}

test('sends a validated goal through Bedrock Converse and returns TaskOps data', async () => {
  let commandInput;
  const bedrock = {
    async send(command) {
      if (command.input.toolConfig) return groundedResult;
      commandInput = command.input;
      return {
        output: { message: { content: [{ text: JSON.stringify(validWorkflow) }] } },
        usage: { inputTokens: 112, outputTokens: 241 }
      };
    }
  };

  const response = await createHandler(bedrock)(event({
    goal: 'Research renewable energy and prepare a five-page report.',
    category: 'research'
  }));
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  const {resources, ...plan} = body.workflow;
  assert.deepEqual(plan, validWorkflow);
  assert.deepEqual(resources.map(item => item.url), ['https://example.edu/lesson']);
  assert.deepEqual(body.usage, { inputTokens: 112, outputTokens: 241 });
  assert.equal(commandInput.modelId, 'us.amazon.nova-2-lite-v1:0');
  assert.equal(commandInput.inferenceConfig.maxTokens, 1200);
  assert.match(commandInput.messages[0].content[0].text, /renewable energy/);
});

test('refresh recommends resources using the existing goal and steps', async () => {
  const body = {goal:'Learn matrix addition',steps:['Check the dimensions']};
  const bedrock = {async send(command) {
    assert.deepEqual(JSON.parse(command.input.messages[0].content[0].text), body);
    assert.equal(command.input.toolConfig.tools[0].systemTool.name,'nova_grounding');
    return groundedResult;
  }};
  const result = await createHandler(bedrock)({...event(body), resource:'/workflow/resources'});
  assert.equal(result.statusCode, 200);
  const [resource] = JSON.parse(result.body).resources;
  assert.equal(resource.title, 'Example lesson');
  assert.ok(resource.url.startsWith('https://'));
});

test('rejects invalid input before invoking Bedrock', async () => {
  let called = false;
  const response = await createHandler({ send: async () => { called = true; } })(event({ goal: '  ' }));
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 400);
  assert.equal(body.error.code, 'INVALID_REQUEST');
  assert.equal(called, false);
});

test('rejects malformed model output', async () => {
  const bedrock = { send: async () => ({ output: { message: { content: [{ text: '{"title":"Incomplete"}' }] } } }) };
  const response = await createHandler(bedrock)(event({ goal: 'Plan a project launch' }), { awsRequestId: 'test-request' });
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 502);
  assert.equal(body.error.code, 'MODEL_RESPONSE_INVALID');
});

test('normalizes fenced JSON without accepting duplicate steps', () => {
  assert.deepEqual(parseWorkflow(`\`\`\`json\n${JSON.stringify(validWorkflow)}\n\`\`\``), validWorkflow);
  assert.throws(() => parseWorkflow(JSON.stringify({
    ...validWorkflow,
    steps: [validWorkflow.steps[0], validWorkflow.steps[0], ...validWorkflow.steps.slice(2)]
  })), /duplicate steps/);
});

function memoryDocuments(store = new Map()) {
  return {
    store,
    async send(command) {
      const input = command.input;
      const key = input.Key.clientId;
      if (input.UpdateExpression) {
        const current = store.get(key)?.generations || 0;
        if (current >= input.ExpressionAttributeValues[':limit']) {
          const error = new Error('quota');
          error.name = 'ConditionalCheckFailedException';
          throw error;
        }
        store.set(key, { generations: current + input.ExpressionAttributeValues[':one'] });
        return {};
      }
      throw new Error('Unexpected DynamoDB operation');
    }
  };
}

test('keeps the state route but does not access DynamoDB while sync is unavailable', async () => {
  const documents = { send: async () => { throw new Error('DynamoDB should not be called'); } };
  const handler = createHandler({ send: async () => { throw new Error('Bedrock should not be called'); } }, { documents });
  for (const method of ['GET', 'PUT']) {
    const response = await handler({ httpMethod: method, resource: '/state' });
    assert.equal(response.statusCode, 503);
    assert.equal(JSON.parse(response.body).error.code, 'STATE_UNAVAILABLE');
  }
});

test('stops workflow generation after the daily quota', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const day = new Date().toISOString().slice(0, 10);
    const documents = memoryDocuments(new Map([[`user-123#gen#${day}`, { generations: 1000000 }]]));
    const response = await createHandler({ send: async () => { throw new Error('should not call bedrock'); } }, { documents })(event({
      goal: 'Plan a project launch'
    }));
    assert.equal(response.statusCode, 429);
    assert.equal(JSON.parse(response.body).error.code, 'GENERATION_QUOTA');
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('creates a Jira epic and child tasks from a workflow', async () => {
  const previous = process.env.JIRA_SECRET_ARN;
  process.env.JIRA_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:jira';
  try {
    const calls = [];
    const secrets = {
      async send() {
        return {
          SecretString: JSON.stringify({
            baseUrl: 'https://example.atlassian.net',
            email: 'dev@example.com',
            apiToken: 'token',
            projectKey: 'task'
          })
        };
      }
    };
    const fetchImpl = async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), authorization: options.headers.Authorization });
      return {
        ok: true,
        async json() { return { key: calls.length === 1 ? 'TASK-1' : `TASK-${calls.length}` }; }
      };
    };
    const response = await createHandler({ send: async () => ({}) }, { secrets, fetch: fetchImpl })({
      httpMethod: 'POST',
      resource: '/workflow/jira',
      requestContext: { authorizer: { sub: 'user-123' } },
      body: JSON.stringify({
        title: 'Prepare the report',
        description: 'Research and draft it.',
        steps: ['Collect sources', 'Draft the report']
      })
    });
    const body = JSON.parse(response.body);

    assert.equal(response.statusCode, 201);
    assert.equal(body.epic.key, 'TASK-1');
    assert.equal(body.epic.url, 'https://example.atlassian.net/browse/TASK-1');
    assert.equal(body.issues.length, 2);
    assert.equal(calls[0].body.fields.issuetype.name, 'Epic');
    assert.equal(calls[1].body.fields.parent.key, 'TASK-1');
    assert.equal(calls[0].body.fields.project.key, 'TASK');
    assert.match(calls[0].authorization, /^Basic /);
  } finally {
    if (previous == null) delete process.env.JIRA_SECRET_ARN;
    else process.env.JIRA_SECRET_ARN = previous;
  }
});

test('adjusts an existing plan with Bedrock and returns updated steps', async () => {
  let commandInput;
  const bedrock = {
    async send(command) {
      commandInput = command.input;
      return {
        output: { message: { content: [{ text: JSON.stringify({
          steps: [
            'List the exam topics and learning objectives',
            'Gather practice problems for limits and derivatives',
            'Complete 15 focused derivative problems',
            'Review mistakes and revisit weak concepts',
            'Run a timed self-test under exam conditions'
          ],
          tools: ['Desmos']
        }) }] } },
        usage: { inputTokens: 300, outputTokens: 180 }
      };
    }
  };

  const response = await createHandler(bedrock)({
    httpMethod: 'POST',
    resource: '/workflow/adjust',
    requestContext: { authorizer: { sub: 'user-123' } },
    body: JSON.stringify({
      title: 'Calculus 1 Review',
      category: 'study',
      steps: ['Review derivatives'],
      instruction: 'Make it concrete for exam prep.'
    })
  });
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.plan.steps.length, 5);
  assert.deepEqual(body.plan.tools, ['Desmos']);
  assert.match(commandInput.messages[0].content[0].text, /Make it concrete/);
  assert.match(commandInput.system[0].text, /revise an existing TaskOps workflow/i);
});

test('rejects an invalid adjust instruction before invoking Bedrock', async () => {
  let called = false;
  const response = await createHandler({ send: async () => { called = true; } })({
    httpMethod: 'POST',
    resource: '/workflow/adjust',
    body: JSON.stringify({ steps: ['Review derivatives'], instruction: '  ' })
  });
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 400);
  assert.equal(body.error.code, 'INVALID_REQUEST');
  assert.equal(called, false);
});

test('keeps completed steps when the model labels them', async () => {
  let commandInput;
  const bedrock = {
    async send(command) {
      commandInput = command.input;
      return {
        output: { message: { content: [{ text: JSON.stringify({
          steps: [
            '[DONE] Review derivatives',
            '[TODO] List the exam topics and learning objectives',
            '[TODO] Gather practice problems for limits and derivatives',
            '[TODO] Complete 15 focused derivative problems',
            '[TODO] Run a timed self-test under exam conditions'
          ],
          tools: ['Desmos']
        }) }] } },
        usage: { inputTokens: 300, outputTokens: 180 }
      };
    }
  };

  const response = await createHandler(bedrock)({
    httpMethod: 'POST',
    resource: '/workflow/adjust',
    requestContext: { authorizer: { sub: 'user-123' } },
    body: JSON.stringify({
      title: 'Calculus 1 Review',
      category: 'study',
      steps: ['[DONE] Review derivatives'],
      instruction: 'Make the remaining work more concrete.'
    })
  });
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(body.plan.steps[0], { text: 'Review derivatives', done: true });
  assert.equal(body.plan.steps[2].done, false);
  assert.equal(body.plan.steps.length, 5);
  assert.match(commandInput.messages[0].content[0].text, /\[DONE\] Review derivatives/);
});

test('measures the 140 character step limit after the completion label', async () => {
  const longStep = 'a'.repeat(140);
  const bedrock = {
    async send() {
      return {
        output: { message: { content: [{ text: JSON.stringify({
          steps: [
            `[DONE] ${longStep}`,
            '[TODO] Gather practice problems for limits and derivatives',
            '[TODO] Complete 15 focused derivative problems',
            '[TODO] Review mistakes and revisit weak concepts',
            '[TODO] Run a timed self-test under exam conditions'
          ],
          tools: []
        }) }] } },
        usage: {}
      };
    }
  };

  const response = await createHandler(bedrock)({
    httpMethod: 'POST',
    resource: '/workflow/adjust',
    requestContext: { authorizer: { sub: 'user-123' } },
    body: JSON.stringify({
      title: 'Calculus 1 Review',
      category: 'study',
      steps: [`[DONE] ${longStep}`],
      instruction: 'Make the remaining work more concrete.'
    })
  });
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.plan.steps[0].text.length, 140);
  assert.equal(body.plan.steps[0].done, true);
});

test('rejects an adjusted step that is too long once the label is removed', async () => {
  const bedrock = {
    async send() {
      return {
        output: { message: { content: [{ text: JSON.stringify({
          steps: [
            `[TODO] ${'b'.repeat(141)}`,
            '[TODO] Gather practice problems for limits and derivatives',
            '[TODO] Complete 15 focused derivative problems',
            '[TODO] Review mistakes and revisit weak concepts',
            '[TODO] Run a timed self-test under exam conditions'
          ],
          tools: []
        }) }] } },
        usage: {}
      };
    }
  };

  const response = await createHandler(bedrock)({
    httpMethod: 'POST',
    resource: '/workflow/adjust',
    requestContext: { authorizer: { sub: 'user-123' } },
    body: JSON.stringify({
      title: 'Calculus 1 Review',
      category: 'study',
      steps: ['[DONE] Review derivatives'],
      instruction: 'Make the remaining work more concrete.'
    })
  });
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 502);
  assert.equal(body.error.code, 'MODEL_RESPONSE_INVALID');
});

test('does not call Jira when the secret is still a placeholder', async () => {
  const previous = process.env.JIRA_SECRET_ARN;
  process.env.JIRA_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:jira';
  try {
    let called = false;
    const response = await createHandler({ send: async () => ({}) }, {
      secrets: { send: async () => ({ SecretString: '{"baseUrl":"","email":"","apiToken":"generated","projectKey":""}' }) },
      fetch: async () => { called = true; return { ok: true, json: async () => ({}) }; }
    })({
      httpMethod: 'POST',
      resource: '/workflow/jira',
      requestContext: { authorizer: { sub: 'user-123' } },
      body: JSON.stringify({ title: 'Prepare the report', steps: ['Collect sources'] })
    });
    assert.equal(response.statusCode, 503);
    assert.equal(JSON.parse(response.body).error.code, 'JIRA_NOT_CONFIGURED');
    assert.equal(called, false);
  } finally {
    if (previous == null) delete process.env.JIRA_SECRET_ARN;
    else process.env.JIRA_SECRET_ARN = previous;
  }
});

test('date fields are forwarded and invalid dates are rejected before inference', async () => {
  let calls = 0;
  const handle = createHandler({ async send(command) {
    if (command.input.toolConfig) return groundedResult;
    calls++;
    const body = JSON.parse(command.input.messages[0].content[0].text);
    assert.equal(body.start, '2026-11-30');
    assert.equal(body.due, '2026-12-15');
    return { output: { message: { content: [{ text: JSON.stringify(validWorkflow) }] } } };
  }});
  const base = { goal: 'Prepare report', category: 'research' };
  assert.equal((await handle(event({ ...base, start: '2026-11-30', due: '2026-12-15' }))).statusCode, 200);
  for (const dates of [{ start: '2026-02-30' }, { due: {} }, { start: '2026-12-15', due: '2026-11-30' }]) {
    assert.equal((await handle(event({ ...base, ...dates }))).statusCode, 400);
  }
  assert.equal(calls, 1);
});

test('rejects a generated category different from the explicit selection', async () => {
  const handle = createHandler({ async send() { return { output: { message: { content: [{ text: JSON.stringify(validWorkflow) }] } } }; } });
  assert.equal((await handle(event({ goal: 'Prepare report', category: 'study' }))).statusCode, 502);
});

test('adjustment preserves completed steps, timing and ordering; rejects invented progress and extra tools', () => {
  const original = ['[DONE] Collect sources [TIME: 30 min]', '[DONE] Draft outline', '[TODO] Write report'];
  const parse = (steps, tools = []) => parseAdjustment(JSON.stringify({ steps, tools }), original);
  assert.equal(parse([...original.slice(0, 2), '[DONE] Write report']).steps[2].done, true);
  for (const steps of [original.slice(1), [original[1], original[0]], ['[TODO] Collect sources [TIME: 30 min]', original[1]], ['[DONE] Collect sources [TIME: 40 min]', original[1]], [...original, '[DONE] Invent evidence']]) {
    assert.throws(() => parse(steps), /preserve|invented/);
  }
  assert.throws(() => parse(original, ['aa','bb','cc','dd','ee','ff']), /tools/);
});

test('rejects blank and overlong adjustment steps before inference', async () => {
  const handle = createHandler({ async send() { assert.fail('must not invoke model'); } });
  for (const step of ['[TODO]', '[TODO] [TIME: 30 min]', '[DONE] ' + 'a'.repeat(200)]) {
    const response = await handle({ ...event({ instruction: 'Simplify the plan', steps: [step] }), resource: '/workflow/adjust' });
    assert.equal(response.statusCode, 400);
  }
});

test('Jira rejects unauthenticated and oversized requests before reading credentials', async () => {
  const handle = createHandler({}, { secrets: { async send() { assert.fail('must not access secrets'); } } });
  const valid = { title: 'Test workflow', steps: ['Collect sources'] };
  const noAuth = await handle({ httpMethod: 'POST', resource: '/workflow/jira', body: JSON.stringify(valid) });
  assert.equal(noAuth.statusCode, 401);
  const oversized = await handle({ ...event({ ...valid, steps: Array.from({ length: 13 }, (_, i) => `Step ${i}`) }), resource: '/workflow/jira' });
  assert.equal(oversized.statusCode, 400);
});

test('legacy workspace sanitizer rejects duplicate step identifiers and overflow', () => {
  const task = { id: 't', title: 'Test task' };
  assert.throws(() => sanitizeWorkspace({ tasks: [{ ...task, steps: [{ id: 'a', text: 'First' }, { id: 'a', text: 'Second' }] }] }), /unique/);
  assert.throws(() => sanitizeWorkspace({ tasks: [{ ...task, steps: Array.from({ length: 31 }, () => 'Test') }] }), /30 steps/);
});
