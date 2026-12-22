import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { registerCopyNotice } from "./src/app/copy-notice";
import { registerLabels } from "./src/app/labels";
import { registerQuestion } from "./src/app/question";
import { registerTeam } from "./src/app/team";
import { registerVisibility } from "./src/app/visibility";

export default definePluginApp((app) => {
  registerVisibility(app);
  registerLabels(app);
  registerCopyNotice(app);
  registerQuestion(app);
  registerTeam(app);
});
