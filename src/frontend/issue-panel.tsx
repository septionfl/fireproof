import ForgeReconciler from "@forge/react";
import { StrictMode } from "react";

import { IssuePanel } from "./screens/IssuePanel";

// The entry of the resource issue-panel-ui of manifest.yml, which the panel of a Jira issue
// renders. The project page has its own (index.tsx).
ForgeReconciler.render(
  <StrictMode>
    <IssuePanel />
  </StrictMode>,
);
