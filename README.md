# TaskOps

TaskOps turns a goal into a step-by-step plan you can save, track, and adjust. Amazon Bedrock generates the plan and recommends web resources. Supabase handles sign-in and keeps your workspace in sync.

## Run the dashboard locally

You need Git, Python 3, and access to a deployed TaskOps backend.

1. Clone the project and open its folder.

   ```sh
   git clone https://github.com/drewvu1158/Taskops.git
   cd Taskops
   ```

2. Copy `taskops-config.example.js` to `taskops-config.js`. Set `apiUrl` and `apiKey` to the workflow endpoint and client key from your team's deployment. If you already have a generated `taskops-config.js`, skip this step.

3. Start the local server and leave the terminal open.

   ```sh
   python -m http.server 8000 --bind 127.0.0.1
   ```

4. Open the [local dashboard](http://127.0.0.1:8000/taskops_dashboard.html), sign in, and select **Create workflow**. Try a goal like “Learn how to add matrices.” Open the task to see its steps and recommended resources.

## Optional setup

- **Browser extension.** In Chrome, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the `taskops-extension` folder. See the [extension guide](taskops-extension/README.md) for client configuration and Firefox setup.
- **AWS and Jira.** To deploy your own backend or enable **Send to Jira**, follow the [backend guide](backend/README.md). Jira export creates an epic with one child task per workflow step.
