import { Route as rootRoute } from "./routes/__root.js";
import { Route as indexRoute } from "./routes/index.js";
import { Route as authRoute } from "./routes/_auth.js";
import { Route as loginRoute } from "./routes/_auth/login.js";
import { Route as acceptInviteRoute } from "./routes/_auth/accept-invite.js";
import { Route as teamRoute } from "./routes/_app/team.js";
import { Route as appRoute } from "./routes/_app.js";
import { Route as overviewRoute } from "./routes/_app/index.js";
import { Route as tenantsRoute } from "./routes/_app/tenants.js";
import { Route as tenantDetailRoute } from "./routes/_app/tenants.$orgId.js";
import { Route as auditRoute } from "./routes/_app/audit.js";
import { Route as metricsRoute } from "./routes/_app/metrics.js";
import { Route as featuresRoute } from "./routes/_app/features.js";
import { Route as authControlRoute } from "./routes/_app/auth.js";
import { Route as securityRoute } from "./routes/_app/security.js";
import { Route as billingRoute } from "./routes/_app/billing.js";
import { Route as costRoute } from "./routes/_app/cost.js";
import { Route as commandCenterRoute } from "./routes/_app/command-center.js";
import { Route as meteringRoute } from "./routes/_app/metering.js";
import { Route as planSimulatorRoute } from "./routes/_app/plan-simulator.js";
import { Route as indexHealthRoute } from "./routes/_app/index-health.js";
import { Route as platformSettingsRoute } from "./routes/_app/platform-settings.js";
import { Route as autoIndexingRoute } from "./routes/_app/auto-indexing.js";

const authWithChildren = authRoute.addChildren([
  loginRoute,
  acceptInviteRoute,
]);

const appWithChildren = appRoute.addChildren([
  overviewRoute,
  tenantsRoute,
  tenantDetailRoute,
  auditRoute,
  metricsRoute,
  featuresRoute,
  securityRoute,
  billingRoute,
  costRoute,
  commandCenterRoute,
  meteringRoute,
  planSimulatorRoute,
  indexHealthRoute,
  platformSettingsRoute,
  autoIndexingRoute,
  authControlRoute,
  teamRoute,
]);

export const routeTree = rootRoute.addChildren([
  indexRoute,
  authWithChildren,
  appWithChildren,
]);
