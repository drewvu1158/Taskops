globalThis.TASKOPS_CONFIG = Object.freeze({
  apiUrl: 'https://example.execute-api.us-east-1.amazonaws.com/prod/workflow',
  apiKey: 'replace-with-the-local-client-key'
});
// Supabase settings live separately in supabase-config.js so AWS deploys do not overwrite them.
