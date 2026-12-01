import test from 'node:test';
import assert from 'node:assert/strict';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_PUBLISHABLE_KEY = 'public-test-key';
const {handler} = await import('../src/authorizer.js');
const event = {authorizationToken:'Bearer test-token', methodArn:'arn:aws:execute-api:us-east-1:123:test/prod/POST/workflow'};
test('authorizer validates bearer token and uses verified Supabase identity', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url,'https://example.supabase.co/auth/v1/user');
    assert.equal(options.headers.Authorization,'Bearer test-token');
    assert.equal(options.redirect,'error');
    return {ok:true,json:async()=>({id:'verified-user'})};
  });
  const result=await handler(event);
  assert.equal(result.context.sub,'verified-user');
  assert.equal(result.policyDocument.Statement[0].Resource,event.methodArn);
});
test('authorizer rejects missing tokens and invalid identities', async t => {
  const fetchMock=t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>null}));
  await assert.rejects(handler({}), /Unauthorized/);
  assert.equal(fetchMock.mock.callCount(),0);
  await assert.rejects(handler(event), /Unauthorized/);
});
