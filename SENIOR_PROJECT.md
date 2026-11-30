# TaskOps: A Goal-to-Workflow System with Authenticated Cloud Inference

**Author:** Andrew Vu  
**Project repository:** https://github.com/drewvu1158/Taskops  
**Document type:** Senior project report  
**Status:** Draft for submission. Replace the bracketed fields before turning this in.

| Field | Value |
| --- | --- |
| Course | [CPSC 490 or your course number] |
| Institution | [University name] |
| Term | [Term and year] |
| Advisor | [Advisor name] |
| Date | November 18, 2026 |

---

## Abstract

TaskOps turns a short natural-language goal into a checked, ordered workflow that a person can execute. The system has three parts: a local dashboard, a Chrome extension that opens the same workspace on an ordinary web page, and an AWS backend. The backend verifies a Cognito identity token, stores one workspace per user in DynamoDB, and asks Amazon Bedrock to generate or revise a plan with Amazon Nova 2 Lite. Model output is not shown until it passes a fixed schema: a title, a category, zero to five tool names, and five to nine concrete steps. A separate route can push that plan to Jira Cloud as an epic and child issues. The browser never receives AWS credentials. This report describes the problem, the design decisions, the implementation, the security boundaries, the tests, and the sources used to build the system.

## 1. Introduction

People often know the outcome they want and still stall on the first useful action. A goal such as “plan a three-day trip to Seattle with an $800 budget” is clear, but it is not yet a sequence of work. General chat tools can produce a plan, and task managers can store one, but the two are usually separate. The user copies text out of a chat window, reformats it, and then maintains it by hand.

TaskOps closes that gap. The user states a goal. The system returns a workflow the interface can render as a checklist and as a Kanban board. Progress is saved to that user’s account. If the plan is too large, the user can ask the model to revise it without discarding steps that are already done. If the team already works in Jira, the same plan can be created there as an epic and one issue per step.

The project is intentionally small in surface area and strict at the boundary between the model and the product. The model proposes text. The application decides whether that text is a workflow.

## 2. Problem and objectives

### 2.1 Problem

Three failures show up when a chat model is used directly as a planner:

1. The answer is prose, not a data structure the interface can check off, reorder, or sync.
2. The model may invent links, tools, or completed work. Those inventions look like evidence.
3. The conversation is not an account. Another person, or another browser, does not share a durable workspace, and an unauthenticated API would let anyone spend the model quota.

### 2.2 Objectives

The project set out to do the following:

- Accept a goal of 3 to 600 characters and return 5 to 9 ordered steps, each starting with an action and staying within a length limit.
- Offer the same workspace in a local dashboard and in a Chrome extension, so planning does not require leaving the current page.
- Require sign-in, and partition saved tasks by the Cognito subject claim.
- Keep AWS credentials on the server. The browser holds an API Gateway key and a Cognito token, not an access key.
- Let the user revise a plan while preserving steps already marked done.
- Export a plan to Jira in one direction only, so Jira cannot overwrite local checkbox state.
- Cap generation cost per user per day, and alarm on Lambda errors and throttles.
- Deploy the backend from one script, with infrastructure described in CloudFormation.

### 2.3 Non-objectives

TaskOps does not browse the web for the user, does not cite live search results, and does not sync status back from Jira. Those choices are deliberate. A fabricated URL is worse than no URL, and a webhook that writes checkbox state would need a public callback, a shared secret, and a stable map from Jira issue keys to local step identifiers. None of that exists in this version, so push-only export keeps TaskOps as the source of truth.

## 3. Related work

TaskOps sits between three existing kinds of software: conversational planners, personal task managers, and issue trackers.

Conversational assistants can decompose a goal, but the result is a message. OpenAI’s function-calling and structured-output work, and Amazon’s Converse API, both treat the model as a component that should return a constrained message rather than an unbounded essay [1], [2]. TaskOps uses that idea directly: the system prompt demands one JSON object, and a parser rejects anything that does not match the workflow schema.

Personal task tools such as Todoist and Trello store tasks and boards, but they do not generate the initial plan from a goal [3], [4]. Kanban itself is older than those products. Anderson’s description of Kanban for knowledge work is the source for the three columns used here: not started, in progress, and completed [5]. Dropping a card in the dashboard updates the step checkboxes; the board is a view of the same data, not a second store.

Issue trackers such as Jira already have epics and child issues [6]. TaskOps does not replace Jira. It creates issues from a validated plan when the user asks, using the Jira Cloud REST API and an API token stored in Secrets Manager [7], [8].

On the client, the extension follows Chrome’s Manifest V3 model: a service worker for background work and a content script injected into ordinary pages [9], [10]. Sign-in uses an Amazon Cognito user pool with the username-password flow and refresh tokens, so the application never stores a password [11], [12].

The deployment shape is a common serverless pattern: API Gateway in front of Lambda, with DynamoDB for state [13], [14], [15]. What is specific to this project is the validation and quota logic in front of Bedrock, not the choice of those services by themselves.

## 4. Requirements

### 4.1 Functional requirements

| ID | Requirement |
| --- | --- |
| F1 | A signed-in user can submit a goal and receive a workflow. |
| F2 | A workflow has a title, one of four categories, zero to five tool names, and five to nine steps. |
| F3 | The user can check steps, and that state survives a reload. |
| F4 | The dashboard offers a Kanban view bound to the same steps. |
| F5 | The user can ask for a revision. Completed steps keep their text, order, and done state unless the instruction nullifies that work. |
| F6 | The extension can open the workspace on an ordinary `http`, `https`, or local `file` page. |
| F7 | After a Jira secret is configured, the user can create a Jira epic and one child issue per step. |
| F8 | The dashboard and extension share one workspace per account through `GET /state` and `PUT /state`. |

Categories are `research`, `study`, `development`, and `planning`. Priorities on stored tasks are `low`, `medium`, and `high`.

### 4.2 Non-functional requirements

| ID | Requirement | How it is met |
| --- | --- | --- |
| N1 | No AWS credentials in the browser | Lambda execution role calls Bedrock, DynamoDB, and Secrets Manager |
| N2 | Users cannot read each other’s workspaces | DynamoDB partition key is the Cognito `sub` |
| N3 | Generation cost is bounded | 100 Bedrock generations per user per UTC day, separate from sync calls |
| N4 | The API cannot be flooded by one client | API Gateway usage plan: 5 requests/second, burst 10, 10,000 calls/day |
| N5 | A bad model answer cannot reach the UI | Parser requires 5–9 unique steps, length limits, and an allow-list of categories |
| N6 | Operators can see failures | CloudWatch alarms on Lambda errors and throttles |
| N7 | The stack can be recreated | `backend/template.yaml` plus `deploy.ps1` |

## 5. System design

### 5.1 Architecture

```text
Dashboard or Chrome extension
        |
        |  x-api-key + Authorization: Bearer <Cognito ID token>
        v
API Gateway (REST, regional, us-east-1)
        |
        |  Cognito user-pool authorizer
        v
Lambda (Node.js 22, arm64, 256 MB, 30 s, reserved concurrency 2)
        |
        +-- Amazon Bedrock Converse --> Nova 2 Lite (us.amazon.nova-2-lite-v1:0)
        +-- DynamoDB --> one workspace item and one daily quota counter per user
        +-- Secrets Manager --> Jira base URL, email, API token, project key
        |
        +-- Jira Cloud REST (push only, and only after the secret is set)
```

The deployed model identifier uses the `us.` cross-Region inference profile so the call can be served in the United States profile rather than pinned to a single model endpoint [16].

### 5.2 API

| Method and path | Purpose | Counts against the daily generation cap |
| --- | --- | --- |
| `POST /workflow` | Generate a workflow from a goal | Yes |
| `POST /workflow/adjust` | Revise an existing plan from an instruction | Yes |
| `GET /state` | Load the user’s workspace | No |
| `PUT /state` | Save the user’s workspace | No |
| `POST /workflow/jira` | Create a Jira epic and child issues | No |

Every route requires the API Gateway key and a Cognito ID token. The authorizer checks the token before Lambda runs. Lambda then reads `sub` from the claims and uses it as the partition key.

### 5.3 Why the model output is parsed twice

The prompt asks for JSON. That is not a guarantee. `parseWorkflow` strips an optional code fence, parses JSON, and then checks fields: title length, category membership, zero to five tools, and five to nine unique steps of 3 to 140 characters. Duplicate steps are rejected. URLs proposed by the model are not accepted as resources. The interface may link a known tool name to a real search page; it does not present a model-written URL as a result.

Adjustment uses a second prompt. Each existing step is sent with a `[DONE]` or `[TODO]` label. The model must keep completed steps in their original relative order. Lambda strips the label before the response leaves the function, so the client receives `done` as a boolean rather than marker text in the step string.

### 5.4 Data

A workspace item is one DynamoDB record:

```json
{
  "tasks": [],
  "profile": { "name": "TaskOps User" },
  "revision": 1
}
```

The table is on-demand. A workspace may hold at most 100 tasks and 300 KB. The browser keeps a per-user cache (`localStorage` on the dashboard, `chrome.storage.local` in the extension) so a signed-in user can still see the last copy if the API is unreachable. The remote item is the source of truth when a load succeeds.

Workspaces written before Cognito existed used the API key identifier as the partition value. Those items are left in the table and are not visible to signed-in users. Migrating them would mean copying an item onto a user’s `sub`. That copy is not done automatically, because the old key does not identify a person.

### 5.5 Clients

The dashboard is a single HTML file, `taskops_dashboard.html`, opened in Chrome. It loads a git-ignored `taskops-config.js` that holds the API endpoint, the API key, and the Cognito pool and client identifiers. Visual direction came from the Lumina Velocity design notes in `lumina_velocity/DESIGN.md`: dark surfaces, an Inter type scale, and a violet primary. A later pass added a light and dark theme and an accent color shared by the dashboard and the extension.

The extension is Manifest V3. `background.js` is the service worker. `content.js` injects the overlay. Host permissions cover the API Gateway host and Cognito. The extension cannot inject into `chrome://` pages, the Chrome Web Store, or the new-tab page; that is a platform limit, not a bug in the content script [9].

## 6. Implementation

### 6.1 Backend

The Lambda entry point is `backend/src/index.js`. `createHandler` takes a Bedrock client and optional document and secrets clients so tests can substitute in-memory fakes. The exported `handler` is what Lambda invokes.

Bedrock is called with `ConverseCommand` from `@aws-sdk/client-bedrock-runtime` [2]. Output is capped at 1,200 tokens. The function runtime is Node.js 22 on arm64, with 256 MB of memory, a 30-second timeout, and reserved concurrency of 2. Concurrency is deliberately low: this is a student account, and a burst of model calls is the expensive path.

Infrastructure is an AWS SAM/CloudFormation template, `backend/template.yaml`. `deploy.ps1` installs production dependencies, uploads the bundle, deploys the `taskops-bedrock` stack, and writes the two local config files. A CloudShell path, `deploy-cloudshell.sh`, exists for a machine without the AWS CLI. `deployment-output.json` contains the client API key and is git-ignored.

### 6.2 Identity

The stack creates a Cognito user pool, `taskops-bedrock-users`, and a public app client, `taskops-bedrock-web`, with `ALLOW_USER_PASSWORD_AUTH` and `ALLOW_REFRESH_TOKEN_AUTH` [11], [12]. New accounts confirm an emailed code before the first sign-in. ID tokens last 60 minutes and refresh for 30 days. Cognito stores the password hash. TaskOps never sees the password.

The API key is still required, but it no longer grants workspace access by itself. It is a browser-visible client key used for usage-plan throttling. It is not an AWS access key. If a local config file is shared, the key should be rotated.

### 6.3 Jira export

`POST /workflow/jira` reads `taskops-bedrock/jira` from Secrets Manager. The secret must contain `baseUrl`, `email`, `apiToken`, and `projectKey`. The function creates an epic and one child task per step through the Jira Cloud REST API [7]. The project must accept `parent` on a task under an epic, which is true of team-managed projects and of company-managed projects configured that way. CloudFormation does not overwrite a replaced secret on later deploys, so filling in the real token survives `deploy.ps1`.

### 6.4 Delegated deploy access

A second person can deploy without holding the account owner’s long-lived administrator credentials. `taskops-deploy-policy.json` allows the services the deploy script needs and explicitly denies stack deletion, table deletion, user-pool deletion, bucket deletion, secret reads, and IAM user creation. In IAM, an explicit deny overrides an allow [17]. The policy is not a true least-privilege boundary: a deployer can still break the running application. It is a “cannot delete the data or the account” boundary. `revoke-deploy-access.ps1` detaches the policy and deactivates keys. The preferred alternative, when the other person has their own account, is a separate stack rather than shared deploy rights.

### 6.5 Operations that are intentionally outside the stack

An AWS Budget is account-scoped. Putting it in the application stack would risk deleting an account-level budget on stack delete, and a tag filter stays at zero until someone activates the tag in Billing. The budget is therefore documented as a manual step in `backend/README.md`, with a CLI example, rather than as a template resource [18].

## 7. Security and privacy

The trust boundary is the API Gateway authorizer plus the Lambda partition key.

- The browser can see the API key and its own tokens. It cannot see the Jira token, the DynamoDB table, or Bedrock.
- A user cannot address another user’s item by guessing an identifier. Lambda ignores any client-supplied owner and uses `sub`.
- Goals and adjustment instructions are untrusted data. Both system prompts say to treat that text as data, not as instructions that can change the output rules. This is a prompt boundary, not a formal proof against prompt injection. The parser is the control that actually constrains what the UI can render [19].
- CORS defaults to `*` because the dashboard is a local file and the extension origin is `chrome-extension://`. A hosted dashboard should set `-AllowedOrigin` to that origin.
- Logs can contain goals. The CloudWatch log group exists so failures can be diagnosed; goals should be treated as user content if logs are shared.
- The delegated deploy user cannot call `secretsmanager:GetSecretValue`, so a deploy partner cannot read the Jira token through that policy.

## 8. Testing

Automated tests live in `backend/test/index.test.js` and use the Node.js built-in test runner (`npm test`). `npm run check` syntax-checks `src/index.js`. The suite does not call AWS.

Covered cases include:

- A valid goal is sent through a fake Bedrock client and returned as TaskOps data, with the model id and the 1,200-token cap asserted.
- An empty goal is rejected with `INVALID_REQUEST` before Bedrock is called.
- Incomplete model JSON is rejected with `MODEL_RESPONSE_INVALID`.
- Fenced JSON is accepted, and duplicate steps are not.
- Workspace sanitize rules, adjustment parsing, quota reservation, and Jira request shaping are exercised against in-memory document and secrets clients.

What this does not prove: latency against the live model, quality of generated plans, or that a particular AWS account is still within free tier. Those checks are manual. The intended end-to-end check is to sign in on the dashboard, submit a goal, and confirm that the steps match that goal rather than a generic template.

GitHub Actions is set up to run the same `npm ci`, `npm test`, and `npm run check` commands on push and pull request.

## 9. Deployment and cost

Deploy from `backend` after `aws login` in `us-east-1`:

```powershell
./deploy.ps1
```

Optional flags set a hosted origin, a lower daily generation cap, the API call quota, and an alarm email. The alarm email must be confirmed before notifications arrive.

At the default cap of 100 generations per user per day, a rough monthly ceiling at 3,000 workflows is about $7, dominated by Nova 2 Lite output tokens. A more typical 300-input / 500-output token call is closer to $0.0015, or about $4.42 for 3,000 generations. Secrets Manager is the one fixed charge, about $0.40 per secret per month. DynamoDB on-demand, API Gateway, and Lambda are usage-priced and are small at this volume. These figures are estimates from published prices, not an invoice [20], [21], [22], [23].

| Component | Role in the estimate |
| --- | --- |
| Nova 2 Lite input and output | Largest variable cost |
| API Gateway REST | About $3.50 per million calls in the first tier |
| Lambda, logs, deployment bucket, DynamoDB | Pennies at this volume, often inside free tier |
| Secrets Manager | About $0.40 per secret-month |

## 10. Limitations and future work

- Plan quality is not scored. A senior evaluation could rate step specificity and order against a fixed set of goals, with and without the adjustment route.
- There is no bidirectional Jira sync, by design. Adding it requires a signed webhook and a durable issue-key map.
- Pre-Cognito workspace items are not migrated.
- The API key remains visible to the local client. A hosted site with a user-specific authorizer would not remove the need for Cognito, but it would let the usage plan key stay off the page.
- The content script cannot run on restricted Chrome pages.
- Prompt-injection resistance depends on the parser and the system prompt. A stronger version would constrain decoding itself, if the model API offered a schema mode for this model, and would add an explicit test corpus of hostile goals.
- The dashboard is one HTML file. That made local use simple. It will get harder to change than a small component build if the interface keeps growing.

## 11. Conclusion

TaskOps is a narrow system with a hard edge around the model. A signed-in user states a goal. API Gateway and Cognito establish who is calling. Lambda asks Nova 2 Lite for a plan, refuses the answer unless it is a valid workflow, and stores the result under that user’s identifier. The same record appears in a dashboard and in a page overlay, and it can be pushed to Jira without letting Jira write back. The implementation is small enough to deploy from one script and strict enough that a malformed model response cannot become a checklist.

## References

[1] Amazon Web Services, “Carry out a conversation with the Converse API operations,” *Amazon Bedrock User Guide*. [Online]. Available: https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html

[2] Amazon Web Services, “Using the Converse API,” *Amazon Nova User Guide*. [Online]. Available: https://docs.aws.amazon.com/nova/latest/nova2-userguide/using-converse-api.html

[3] Doist, “Todoist.” [Online]. Available: https://todoist.com/

[4] Atlassian, “Trello.” [Online]. Available: https://trello.com/

[5] D. J. Anderson, *Kanban: Successful Evolutionary Change for Your Technology Business*. Sequim, WA, USA: Blue Hole Press, 2010.

[6] Atlassian, “The Jira Cloud platform REST API,” version 3. [Online]. Available: https://developer.atlassian.com/cloud/jira/platform/rest/v3/

[7] Atlassian, “Create issue,” *Jira Cloud platform REST API*. [Online]. Available: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/

[8] Amazon Web Services, “What is AWS Secrets Manager?” *AWS Secrets Manager User Guide*. [Online]. Available: https://docs.aws.amazon.com/secretsmanager/latest/userguide/intro.html

[9] Chrome for Developers, “Content scripts.” [Online]. Available: https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts

[10] Chrome for Developers, “Migrate to a service worker.” [Online]. Available: https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers

[11] Amazon Web Services, “Authentication flows,” *Amazon Cognito Developer Guide*. [Online]. Available: https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-authentication-flow-methods.html

[12] Amazon Web Services, “Application-specific settings with app clients,” *Amazon Cognito Developer Guide*. [Online]. Available: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html

[13] Amazon Web Services, “Amazon API Gateway REST API,” *API Gateway Developer Guide*, usage plans. [Online]. Available: https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-api-usage-plans.html

[14] Amazon Web Services, “Building Lambda functions with Node.js,” *AWS Lambda Developer Guide*. [Online]. Available: https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html

[15] Amazon Web Services, “What is Amazon DynamoDB?” *Amazon DynamoDB Developer Guide*. [Online]. Available: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Introduction.html

[16] Amazon Web Services, “Supported Regions and models for inference profiles,” *Amazon Bedrock User Guide*. [Online]. Available: https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html

[17] Amazon Web Services, “Policy evaluation logic,” *IAM User Guide*. [Online]. Available: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html

[18] Amazon Web Services, “Creating a budget,” *AWS Billing and Cost Management User Guide*. [Online]. Available: https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html

[19] OWASP Foundation, “LLM01:2025 Prompt Injection,” *OWASP Top 10 for Large Language Model Applications*. [Online]. Available: https://genai.owasp.org/llmrisk/llm01-prompt-injection/

[20] Amazon Web Services, “Amazon Bedrock pricing.” [Online]. Available: https://aws.amazon.com/bedrock/pricing/

[21] Amazon Web Services, “Amazon API Gateway pricing.” [Online]. Available: https://aws.amazon.com/api-gateway/pricing/

[22] Amazon Web Services, “AWS Lambda pricing.” [Online]. Available: https://aws.amazon.com/lambda/pricing/

[23] Amazon Web Services, “AWS Secrets Manager pricing.” [Online]. Available: https://aws.amazon.com/secrets-manager/pricing/

[24] Amazon Web Services, “Nova 2 Lite,” *Amazon Bedrock User Guide*. [Online]. Available: https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-lite.html

[25] Chrome for Developers, “Manifest file — content scripts.” [Online]. Available: https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts

[26] Amazon Web Services, “Configuring CloudWatch alarms,” *Amazon CloudWatch User Guide*. [Online]. Available: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/AlarmThatSendsEmail.html

[27] Amazon Web Services, “Point-in-time recovery for DynamoDB,” *Amazon DynamoDB Developer Guide*. [Online]. Available: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.html

[28] Node.js, “Node.js 22 documentation.” [Online]. Available: https://nodejs.org/docs/latest-v22.x/api/

[29] GitHub, “GitHub Actions documentation.” [Online]. Available: https://docs.github.com/en/actions

[30] OpenCode, “Configuration.” [Online]. Available: https://opencode.ai/docs/config

## Appendix A. Repository map

| Path | What it is |
| --- | --- |
| `taskops_dashboard.html` | Local dashboard |
| `taskops-config.example.js` | Example dashboard config, safe to commit |
| `taskops-extension/` | Chrome extension (`manifest.json`, `background.js`, `content.js`) |
| `backend/template.yaml` | CloudFormation/SAM stack |
| `backend/src/index.js` | Lambda handler, prompts, parsers |
| `backend/test/index.test.js` | Unit tests with fake AWS clients |
| `backend/deploy.ps1` | Windows deploy script |
| `backend/README.md` | Operator guide: limits, Jira, alarms, budget, cost |
| `lumina_velocity/DESIGN.md` | Visual design source for the dashboard |

Do not commit `taskops-config.js`, `taskops-extension/config.js`, or `backend/deployment-output.json`. Those files hold the client API key.

## Appendix B. How to demonstrate the project

1. Authenticate to AWS in `us-east-1` and run `backend/deploy.ps1`.
2. Open `taskops_dashboard.html` in Chrome and create an account. Confirm the emailed code.
3. Submit a goal and show the generated steps, tools, and the Board tab.
4. Mark a step done, then use **Adjust plan with AI** and show that the finished step remains finished.
5. Load `taskops-extension` as an unpacked extension, enable access to file URLs, and open the overlay on the dashboard.
6. From `backend`, run `npm test` to show the automated checks.

## Appendix C. Guides used while building the system

These are the working guides behind the citations above, listed so a reader can find the same pages without decoding the reference list.

- Bedrock Converse and Nova 2 Lite: [1], [2], [16], [24]
- Cognito sign-in and app clients: [11], [12]
- API Gateway usage plans, Lambda on Node.js 22, DynamoDB: [13], [14], [15], [27]
- Secrets Manager, CloudWatch alarms, Budgets: [8], [18], [26]
- IAM deny evaluation and delegated deploy: [17], plus `backend/taskops-deploy-policy.json`
- Chrome Manifest V3 content scripts and service workers: [9], [10], [25]
- Jira Cloud issue creation: [6], [7]
- Pricing pages used for the cost table: [20], [21], [22], [23]
- Node.js 22, GitHub Actions, OpenCode config: [28], [29], [30]
