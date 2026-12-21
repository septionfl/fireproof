import { rovo, view } from "@forge/bridge";
import { useEffect, useRef, useState } from "react";

import { ASSURANCE_AGENT, questionForAgent } from "./labels";

// What the page of an assessment draws of the Rovo agent of this app. ask is there only where Rovo
// is enabled and the Forge context names the Jira project, and couldNotOpen says that the last
// press did not open Rovo Chat.
export type AssuranceAgent = { ask: (() => void) | undefined; couldNotOpen: boolean };

function fieldOf(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

// The key is the one of the Forge context, extension.project.key of a jira:projectPage. The types
// of @forge/bridge 7.5.0 give extension no shape, so every step is read as unknown.
// The key is trimmed, and a key of spaces only is no key. The action of the agent refuses such a
// key, so the question would name no project.
function projectKeyIn(context: unknown): string | undefined {
  const key = fieldOf(fieldOf(fieldOf(context, "extension"), "project"), "key");
  const trimmed = typeof key === "string" ? key.trim() : "";
  return trimmed === "" ? undefined : trimmed;
}

// The context is asked for only where Rovo is enabled, so a site without Rovo costs one call of the
// bridge.
// The answer comes from the page of Jira and its type is not checked on the way, so only true
// itself counts. The text "false" is truthy.
async function projectKeyWhereRovoIsEnabled(): Promise<string | undefined> {
  const isEnabled: unknown = await rovo.isEnabled();
  if (isEnabled !== true) {
    return undefined;
  }
  return projectKeyIn(await view.getContext());
}

export function useAssuranceAgent(): AssuranceAgent {
  const [projectKey, setProjectKey] = useState<string | undefined>(undefined);
  const [couldNotOpen, setCouldNotOpen] = useState(false);
  // A press that arrives while the rovo.open before it is not answered is ignored, so that two
  // quick presses open one chat. It is a ref, because the second press can arrive before the page
  // is drawn again.
  const isOpening = useRef(false);

  useEffect(() => {
    let isCurrent = true;
    projectKeyWhereRovoIsEnabled().then(
      (key) => {
        if (isCurrent) {
          setProjectKey(key);
        }
      },
      (reason: unknown) => {
        // A question that is rejected leaves the page without the button and without a message. As
        // for invoke, the reason is for the console of the browser.
        console.error("rovo.isEnabled or view.getContext was rejected:", reason);
      },
    );
    return () => {
      isCurrent = false;
    };
  }, []);

  if (projectKey === undefined) {
    return { ask: undefined, couldNotOpen: false };
  }
  return {
    couldNotOpen,
    // Opening the chat is no write, so it does not go through writes.ts and waits for none.
    ask: () => {
      if (isOpening.current) {
        return;
      }
      isOpening.current = true;
      rovo.open({ type: "forge", ...ASSURANCE_AGENT, prompt: questionForAgent(projectKey) }).then(
        () => {
          isOpening.current = false;
          setCouldNotOpen(false);
        },
        (reason: unknown) => {
          isOpening.current = false;
          console.error("rovo.open was rejected:", reason);
          setCouldNotOpen(true);
        },
      );
    },
  };
}
