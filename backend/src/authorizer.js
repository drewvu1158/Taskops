const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;

export async function handler(event) {
  if (!supabaseUrl || !publishableKey) {
    throw new Error('Supabase authorizer is not configured.');
  }

  const authorization = event?.authorizationToken || '';

  if (typeof authorization !== 'string' || !/^Bearer \S+$/i.test(authorization)) {
    throw new Error('Unauthorized');
  }

  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: publishableKey,
      Authorization: authorization
    },
    signal: AbortSignal.timeout(8000),
    redirect: 'error'
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error('Unauthorized');
  }

  if (!response.ok) {
    throw new Error('Supabase authentication service unavailable.');
  }

  const user = await response.json();

  if (
    typeof user?.id !== 'string' ||
    !/^[A-Za-z0-9-]{1,128}$/.test(user.id)
  ) {
    throw new Error('Unauthorized');
  }

  return {
    principalId: user.id,
    policyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Action: 'execute-api:Invoke',
          Effect: 'Allow',
          Resource: event.methodArn
        }
      ]
    },
    context: {
      sub: user.id
    }
  };
}