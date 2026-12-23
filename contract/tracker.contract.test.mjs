import { callGh, callGit } from "../skills/flow/flowctl.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { defineTrackerContractTests } from "../test/tracker-contract-cases.mjs";

defineTrackerContractTests({
  name: "GitHub tracker",
  tracker: githubTracker({ gh: callGh, git: callGit }),
  writable: false,
  urlPattern: /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+#issuecomment-\d+$/,
  fixture: {
    kind: "github",
    supportsPullRequests: true,
    flowId: 89,
    issueWithComments: 89,
    openLabel: "flow:active",
    closedLabel: "flow:done",
    flowLabel: "flow:feature",
    missingNumber: 999999,
    refPattern: /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/89$/,
  },
});
