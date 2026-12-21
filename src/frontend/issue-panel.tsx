import ForgeReconciler from "@forge/react";
import { StrictMode } from "react";

import { IssuePanel } from "./screens/IssuePanel";

// The entry of manifest.yml's issue-panel-ui resource, which a Jira issue's panel renders. The
// project page has its own (index.tsx).
ForgeReconciler.render(
  <StrictMode>
    <IssuePanel />
  </StrictMode>,
);
