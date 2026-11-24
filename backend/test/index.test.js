import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandler, parseWorkflow, parseAdjustment } from '../src/index.js';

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

function event(body) {
  return { httpMethod: 'POST', body: JSON.stringify(body) };
}

test('sends a validated goal through Bedrock Converse and returns TaskOps data', async () => {
  let commandInput;
  const bedrock = {
    async send(command) {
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
  assert.deepEqual(body.workflow, validWorkflow);
  assert.deepEqual(body.usage, { inputTokens: 112, outputTokens: 241 });
  assert.equal(commandInput.modelId, 'us.amazon.nova-2-lite-v1:0');
  assert.equal(commandInput.inferenceConfig.maxTokens, 1200);
  assert.match(commandInput.messages[0].content[0].text, /renewable energy/);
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
      if (input.Item) {
        const previous = store.get(input.Item.clientId);
        if (input.ConditionExpression) {
          const expected = input.ExpressionAttributeValues?.[':expected'];
          const accepted = expected === 0 ? (!previous || previous.revision === undefined || previous.revision === 0) : previous?.revision === expected;
          if (!accepted) {
            const error = new Error('stale write');
            error.name = 'ConditionalCheckFailedException';
            throw error;
          }
        }
        store.set(input.Item.clientId, input.Item);
        return {};
      }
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
      return { Item: store.get(key) };
    }
  };
}

test('stores and reloads a shared workspace', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const documents = memoryDocuments();
    const handler = createHandler({ send: async () => { throw new Error('bedrock should not be called'); } }, { documents });
    const saved = await handler({
      httpMethod: 'PUT',
      resource: '/state',
      requestContext: { authorizer: { claims: { sub: 'test-user-1' } } },
      body: JSON.stringify({
        revision: 0,
        tasks: [{ id: 'task-1', title: 'Shared workflow', description: 'Keep both clients aligned', steps: [{ id: 's1', text: 'Do the first step', done: true }] }],
        profile: { name: 'Ava' }
      })
    });
    const loaded = await handler({
      httpMethod: 'GET',
      resource: '/state',
      requestContext: { authorizer: { claims: { sub: 'test-user-1' } } }
    });
    const savedBody = JSON.parse(saved.body);
    const loadedBody = JSON.parse(loaded.body);

    assert.equal(saved.statusCode, 200);
    assert.equal(loaded.statusCode, 200);
    assert.equal(loadedBody.initialized, true);
    assert.equal(loadedBody.profile.name, 'Ava');
    assert.equal(loadedBody.tasks[0].title, 'Shared workflow');
    assert.equal(loadedBody.tasks[0].steps[0].done, true);
    assert.equal(loadedBody.revision, savedBody.revision);

    const kept = await handler({
      httpMethod: 'PUT',
      resource: '/state',
      requestContext: { authorizer: { claims: { sub: 'test-user-1' } } },
      body: JSON.stringify({ tasks: savedBody.tasks, revision: savedBody.revision })
    });
    assert.equal(JSON.parse(kept.body).profile.name, 'Ava');
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('rejects an invalid workspace before writing', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    let called = false;
    const documents = { send: async () => { called = true; return {}; } };
    const response = await createHandler({ send: async () => ({}) }, { documents })({
      httpMethod: 'PUT',
      resource: '/state',
      requestContext: { authorizer: { claims: { sub: 'test-user-1' } } },
      body: JSON.stringify({ tasks: [{ title: 'Missing id' }] })
    });
    assert.equal(response.statusCode, 400);
    assert.equal(JSON.parse(response.body).error.code, 'INVALID_REQUEST');
    assert.equal(called, false);
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('stops workflow generation after the daily quota', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const day = new Date().toISOString().slice(0, 10);
    const documents = memoryDocuments(new Map([[`test-user-1#gen#${day}`, { generations: 1000000 }]]));
    const response = await createHandler({ send: async () => { throw new Error('should not call bedrock'); } }, { documents })({
      ...event({ goal: 'Plan a project launch' }),
      requestContext: { authorizer: { claims: { sub: 'test-user-1' } } }
    });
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

test('stores workspaces per Cognito user instead of sharing them', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const documents = memoryDocuments();
    const handler = createHandler({ send: async () => { throw new Error('bedrock should not be called'); } }, { documents });
    const put = (sub, title) => handler({
      httpMethod: 'PUT',
      resource: '/state',
      requestContext: { authorizer: { claims: { sub } } },
      body: JSON.stringify({ tasks: [{ id: 'task-1', title }], revision: 0 })
    });
    const get = sub => handler({
      httpMethod: 'GET',
      resource: '/state',
      requestContext: { authorizer: { claims: { sub } } }
    });

    await put('11111111-1111-4111-8111-111111111111', 'Ava workspace');
    await put('22222222-2222-4222-8222-222222222222', 'Marco workspace');
    const ava = JSON.parse((await get('11111111-1111-4111-8111-111111111111')).body);
    const marco = JSON.parse((await get('22222222-2222-4222-8222-222222222222')).body);

    assert.equal(ava.tasks[0].title, 'Ava workspace');
    assert.equal(marco.tasks[0].title, 'Marco workspace');
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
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
            '[DONE] List the exam topics and learning objectives',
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
    body: JSON.stringify({
      title: 'Calculus 1 Review',
      category: 'study',
      steps: ['[DONE] Review derivatives', '[TODO] List the exam topics and learning objectives'],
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


test('rejects stale workspace revision instead of losing another device’s edits', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const documents = memoryDocuments();
    const handler = createHandler({ send: async () => ({}) }, { documents });
    const owner = { authorizer: { claims: { sub: 'user-123' } } };
    const save = (revision, title) => handler({
      httpMethod: 'PUT', resource: '/state', requestContext: owner,
      body: JSON.stringify({ revision, tasks: [{ id: 'task', title, steps: [] }] })
    });
    const first = await save(0, 'Initial');
    assert.equal(first.statusCode, 200);
    assert.equal(JSON.parse(first.body).revision, 1);
    const second = await save(1, 'Updated on device A');
    assert.equal(second.statusCode, 200);
    const stale = await save(1, 'Stale change from device B');
    assert.equal(stale.statusCode, 409);
    assert.equal(JSON.parse(stale.body).error.code, 'WORKSPACE_CONFLICT');
    const loaded = await handler({ httpMethod: 'GET', resource: '/state', requestContext: owner });
    assert.equal(JSON.parse(loaded.body).tasks[0].title, 'Updated on device A');
    assert.equal(JSON.parse(loaded.body).revision, 2);
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('rejects model adjustments that drop completed steps', () => {
  const adjusted = JSON.stringify({
    steps: ['[TODO] Collect sources', '[TODO] Make outline', '[TODO] Write draft', '[TODO] Revise draft', '[TODO] Submit'],
    tools: []
  });
  assert.throws(() => parseAdjustment(adjusted, ['[DONE] Find sources']), /omitted a completed step/);
});

test('allows marking an existing unfinished step complete in an adjustment', () => {
  const adjusted = JSON.stringify({
    steps: ['[DONE] Collect sources', '[DONE] Make outline', '[TODO] Write draft', '[TODO] Revise draft', '[TODO] Submit'],
    tools: []
  });
  assert.equal(parseAdjustment(adjusted, ['[DONE] Collect sources', '[TODO] Make outline']).steps[1].done, true);
});


test('never uses an API key as a user identity when DynamoDB is configured', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    let databaseCalled = false;
    const documents = { send: async () => { databaseCalled = true; return {}; } };
    const handler = createHandler({ send: async () => ({}) }, { documents });
    const response = await handler({
      httpMethod: 'GET', resource: '/state',
      requestContext: { identity: { apiKeyId: 'shared-api-key' } }
    });
    assert.equal(response.statusCode, 401);
    assert.equal(JSON.parse(response.body).error.code, 'AUTH_REQUIRED');
    assert.equal(databaseCalled, false);
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});


test('legacy clients can save without a revision and preserve profile', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const documents = memoryDocuments();
    const handler = createHandler({ send: async () => ({}) }, { documents });
    const requestContext = { authorizer: { claims: { sub: 'legacy-user' } } };
    const save = body => handler({ httpMethod: 'PUT', resource: '/state', requestContext, body: JSON.stringify(body) });
    const first = await save({ tasks: [{ id: 't', title: 'Initial' }], profile: { name: 'Ava' } });
    assert.equal(first.statusCode, 200);
    assert.equal(JSON.parse(first.body).revision, 1);
    const second = await save({ tasks: [{ id: 't', title: 'Edited' }] });
    assert.equal(second.statusCode, 200);
    assert.equal(JSON.parse(second.body).revision, 2);
    assert.equal(JSON.parse(second.body).profile.name, 'Ava');
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('revision zero upgrades legacy DynamoDB items without a revision', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    for (const revision of [undefined, 0]) {
      const documents = memoryDocuments(new Map([['old-user', { clientId: 'old-user', revision, payload: JSON.stringify({ tasks: [], profile: { name: 'Ava' } }) }]]));
      const handler = createHandler({ send: async () => ({}) }, { documents });
      const response = await handler({ httpMethod: 'PUT', resource: '/state', requestContext: { authorizer: { claims: { sub: 'old-user' } } }, body: JSON.stringify({ tasks: [], revision: 0 }) });
      assert.equal(response.statusCode, 200);
      assert.equal(JSON.parse(response.body).revision, 1);
      assert.equal(JSON.parse(response.body).profile.name, 'Ava');
    }
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('rejects duplicate step ids and oversized step lists rather than losing data', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const handler = createHandler({ send: async () => ({}) }, { documents: memoryDocuments() });
    for (const steps of [[{ id: 's', text: 'One' }, { id: 's', text: 'Two' }], Array.from({ length: 31 }, (_, i) => ({ id: `s${i}`, text: 'Step' }))]) {
      const response = await handler({ httpMethod: 'PUT', resource: '/state', requestContext: { authorizer: { claims: { sub: 'user-1' } } }, body: JSON.stringify({ revision: 0, tasks: [{ id: 't', title: 'Test', steps }] }) });
      assert.equal(response.statusCode, 400);
    }
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('rejects blank labelled adjustment steps without contacting Bedrock', async () => {
  const handler = createHandler({ send: async () => { assert.fail('Bedrock must not be called'); } });
  const response = await handler({ httpMethod: 'POST', resource: '/workflow/adjust', body: JSON.stringify({ steps: ['[DONE] '], instruction: 'Revise the plan' }) });
  assert.equal(response.statusCode, 400);
});

test('deployed Jira route requires a Cognito subject before reading credentials', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const handler = createHandler({ send: async () => ({}) }, { secrets: { send: async () => { assert.fail('Secrets must not be read'); } } });
    const response = await handler({ httpMethod: 'POST', resource: '/workflow/jira', requestContext: { identity: { apiKeyId: 'shared' } }, body: JSON.stringify({ title: 'Test', steps: ['Do work'] }) });
    assert.equal(response.statusCode, 401);
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});


test('conditional writes reject an overlapping save after both requests read the same revision', async () => {
  const previous = process.env.STATE_TABLE_NAME;
  process.env.STATE_TABLE_NAME = 'taskops-state';
  try {
    const documents = memoryDocuments();
    const handler = createHandler({ send: async () => ({}) }, { documents });
    const requestContext = { authorizer: { claims: { sub: 'race-user' } } };
    const save = (revision, title) => handler({ httpMethod: 'PUT', resource: '/state', requestContext, body: JSON.stringify({ revision, tasks: [{ id: 't', title }] }) });
    assert.equal((await save(0, 'Initial')).statusCode, 200);
    const responses = await Promise.all([save(1, 'First edit'), save(1, 'Second edit')]);
    assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 409]);
    assert.equal(documents.store.get('race-user').revision, 2);
  } finally {
    if (previous == null) delete process.env.STATE_TABLE_NAME;
    else process.env.STATE_TABLE_NAME = previous;
  }
});

test('rejects Jira exports beyond the supported step limit without reading credentials', async () => {
  const handler = createHandler({ send: async () => ({}) }, { secrets: { send: async () => { assert.fail('Secrets must not be read'); } } });
  const response = await handler({ httpMethod: 'POST', resource: '/workflow/jira', body: JSON.stringify({ title: 'Test', steps: Array.from({ length: 13 }, () => 'Do work') }) });
  assert.equal(response.statusCode, 400);
});

test('rejects too many model tools and reordered completed steps', () => {
  const steps = ['[DONE] Collect sources', '[DONE] Make outline', '[TODO] Write draft', '[TODO] Revise draft', '[TODO] Submit'];
  assert.throws(() => parseAdjustment(JSON.stringify({ steps, tools: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'] }), steps), /too many tools/);
  assert.throws(() => parseAdjustment(JSON.stringify({ steps: [steps[1], steps[0], ...steps.slice(2)], tools: [] }), steps), /completed step/);
});
