# TaskOps

TaskOps turns a goal into a workflow you can track and adjust. AWS generates the plan with Amazon Bedrock, and Supabase handles sign-in and saves your workspace.

## Set up TaskOps

### 1. Get the project

Create an [AWS account](https://aws.amazon.com/) and a [Supabase account](https://supabase.com/dashboard). Install [Git](https://git-scm.com/downloads) and [Python 3](https://www.python.org/downloads/). To deploy from your computer, also install [Node.js 22 or later](https://nodejs.org/en/download) and [AWS CLI v2.32.0 or later](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) and use PowerShell. You can use [AWS CloudShell](#deploy-from-aws-cloudshell) for deployment if you prefer to work in the AWS console.

```sh
git clone https://github.com/drewvu1158/Taskops.git
cd Taskops
```

### 2. Set up Supabase

1. In the Supabase dashboard, select **New project**. Name it `TaskOps`, set a database password, and wait for the project to finish provisioning.
2. Open **SQL Editor** → **New query**. Copy the contents of [supabase-setup.sql](supabase-setup.sql) into the editor and click **Run**. It creates the workspace table and limits each signed-in user to their own data.
3. Open the project's **Connect** dialog and copy the **Project URL** and **Publishable key**. Open `supabase-config.js` in the TaskOps folder and replace the values with yours. Use the `sb_publishable_` key and keep secret or service-role keys out of browser files. [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)

   ```js
   window.TASKOPS_SUPABASE_CONFIG = Object.freeze({
     url: 'https://YOUR-PROJECT-REF.supabase.co',
     publishableKey: 'sb_publishable_YOUR_KEY'
   });
   ```

4. Go to **Authentication** → **Users** → **Add user** → **Create new user**. Enter your email and a password, leave **Auto Confirm User** checked, and create the user. You can sign in with this account immediately. To enable sign-up and password reset from TaskOps, follow [Set up email codes](#set-up-email-codes).

### 3. Deploy to AWS

In PowerShell, sign in and check that the CLI is using the AWS account where you want to deploy. If your CLI is already signed in, start with the second command. If your organization uses IAM Identity Center, use its configured `aws sso login` profile and set `$env:AWS_PROFILE` to that profile name before deploying. [AWS CLI sign-in](https://docs.aws.amazon.com/signin/latest/userguide/command-line-sign-in.html)

```powershell
aws login --region us-east-1
aws sts get-caller-identity
```

From the TaskOps folder, replace the two placeholders with the same values you put in `supabase-config.js`, then run this command.

```powershell
.\backend\deploy.ps1 -SupabaseUrl 'https://YOUR-PROJECT-REF.supabase.co' -SupabasePublishableKey 'sb_publishable_YOUR_KEY'
```

The script deploys the `taskops-bedrock` stack in **US East (N. Virginia)** and writes `taskops-config.js` with the API endpoint and key. CloudFormation sets up Lambda, API Gateway, the DynamoDB usage counter, and the Jira secret. The app uses [Amazon Nova 2 Lite](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-lite.html) through Bedrock. AWS resources and model usage can incur charges.

### 4. Run the dashboard

From the TaskOps folder, start the local web server and leave the terminal open.

```sh
python -m http.server 8000 --bind 127.0.0.1
```

Open the [TaskOps dashboard](http://127.0.0.1:8000/taskops_dashboard.html) and sign in with the email and password you created in Supabase. Select **Create workflow** and try “Learn how to add matrices.” Open the workflow, check off a step, then sign in from a private browser window to confirm the workflow and checkbox were saved to Supabase. If your computer uses `python3` or `py`, use that in place of `python`.

## Optional setup

### Connect Jira Cloud

1. Open your Jira Cloud site and choose a project (called a **space** in Jira). A team-managed software space works for this setup. The account you use must be able to create **Epic** and **Task** work items there. Copy your site URL, such as `https://your-team.atlassian.net`, and the space key from its settings, such as `TASK`. If you need a new space, [create one in Jira](https://support.atlassian.com/jira-software-cloud/docs/create-a-new-project/).
2. Sign in to [Atlassian API tokens](https://id.atlassian.com/manage-profile/security/api-tokens) with that same account. Select **Create API token**, name it `TaskOps`, choose an expiration date, and copy the token when it appears. Use the token option without scopes because TaskOps calls your Jira site URL directly. [Atlassian token guide](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
3. In the AWS console, switch to **US East (N. Virginia)**. Open **Secrets Manager** and select `taskops-bedrock/jira`, which the deploy script created. If you changed the stack name, use `<stack-name>/jira`. Choose **Retrieve secret value** → **Edit** → **Plaintext**, replace the contents with the JSON below using your own values, then save. Use the email address of the Atlassian account that created the token. [AWS secret editing guide](https://docs.aws.amazon.com/secretsmanager/latest/userguide/manage_update-secret-value.html)

   ```json
   {
     "baseUrl": "https://your-team.atlassian.net",
     "email": "your-atlassian-email@example.com",
     "apiToken": "PASTE_YOUR_ATLASSIAN_API_TOKEN_HERE",
     "projectKey": "TASK"
   }
   ```

4. Open a TaskOps workflow with 1–12 steps and click **Send to Jira**. Follow the returned Jira link and check that it opens an epic with one child task per step.

The workflow Lambda reads the token from Secrets Manager using the secret ARN set during deployment. Keep the token in Secrets Manager and replace it there when it expires. Changes can take up to a minute to reach a running Lambda.

### Set up email codes

1. In Supabase **Authentication** → **URL Configuration**, set the **Site URL** to `http://127.0.0.1:8000/taskops_dashboard.html` and add the same address under **Redirect URLs**. Use your hosted dashboard URL if you host TaskOps.
2. Keep **Confirm email** enabled for the Email provider. In **Authentication** → **Emails** → **Templates**, replace the body of both **Confirm sign up** and **Reset password** with the following, then save each template.

   ```html
   <p>Your TaskOps code is {{ .Token }}.</p>
   ```

3. For delivery to users outside your Supabase project team, add a custom SMTP provider. In Supabase's **SMTP Settings**, enter the sender address and the host, port, username, and password from your email provider. Test **Create account** and **Forgot password** in TaskOps by entering the code from the email. [Supabase SMTP setup](https://supabase.com/docs/guides/auth/auth-smtp)

### Install the browser extension

Copy your Supabase URL and publishable key into `taskops-extension/supabase-config.js` too. The PowerShell deploy writes `taskops-extension/config.js` for you. If you deployed with CloudShell, copy `taskops-extension/config.example.js` to `taskops-extension/config.js` and set `apiUrl` and `apiKey` from your deployment output.

In Chrome, open `chrome://extensions`, turn on **Developer mode**, and use **Load unpacked** to select `taskops-extension`. Refresh an ordinary webpage, open **TaskOps Overlay**, and sign in with the same Supabase account. [Firefox and extension setup](taskops-extension/README.md)

### Deploy from AWS CloudShell

In the AWS console, select **US East (N. Virginia)** and open [CloudShell](https://docs.aws.amazon.com/cloudshell/latest/userguide/getting-started.html). It uses your AWS console session. Clone the repo there as well and replace the example values with your Supabase URL and key.

```bash
git clone https://github.com/drewvu1158/Taskops.git
cd Taskops/backend
SUPABASE_URL='https://YOUR-PROJECT-REF.supabase.co' \
SUPABASE_PUBLISHABLE_KEY='sb_publishable_YOUR_KEY' \
bash deploy-cloudshell.sh
```

In CloudShell, choose **Actions** → **Download file** and enter `Taskops/backend/deployment-output.json` from your CloudShell home directory. In your local clone, copy [taskops-config.example.js](taskops-config.example.js) to `taskops-config.js`. Set `apiUrl` to `endpoint` and `apiKey` to `apiKey` from the downloaded file. Keep that output private. Continue with [Run the dashboard](#4-run-the-dashboard).

## Troubleshooting

- **AWS deployment failed.** Check that `aws sts get-caller-identity` shows the intended account, then check the stack's **Events** in CloudFormation for the resource and error. [Backend deployment and permissions](backend/README.md#deploy)
- **CloudFormation reports insufficient unreserved Lambda concurrency.** Check the Lambda concurrent executions quota in **Service Quotas** for `us-east-1`. TaskOps reserves two executions and AWS requires 100 to remain unreserved. Request a quota increase if needed. [Lambda reserved concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)
- **Sign-in works, but workflows won't generate.** Check that you deployed with the same Supabase project as the dashboard and that `taskops-config.js` contains the endpoint and key from that deployment. Check the workflow Lambda logs in CloudWatch if the error continues.
- **Workflows generate, but changes won't sync.** In your Supabase project, check that `public.workspaces` exists and that the SQL setup finished successfully.
- **Jira rejects the export.** Check the site URL, account email, token expiration, space key, and the account's permission to create Epics and Tasks in that space.
