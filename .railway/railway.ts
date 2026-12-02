import { defineRailway, github, project, service } from "railway/iac";

export const partial = "app";
export default defineRailway((ctx) => {
  const branch = ctx.environment === "production" ? "main" : "dev";

  const app = service("app", {
    source: github("yangelides17/zoh-mvp-v3", { branch, checkSuites: false }),
    build: { buildCommand: "npm run typecheck && npm test && npm run build", buildEnvironment: "V3", builder: "RAILPACK" },
    start: "node dist/index.js",
    healthcheck: "/health",
    healthcheckTimeout: 60,
    preDeploy: "npm run db:migrate",
    deploy: {
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
    },
    replicas: { "us-east4-eqdc4a": 1 },
  });

  return project("zoh-mvp-v3", {
    variables: { managed: false },
    resources: [app],
  });
});
