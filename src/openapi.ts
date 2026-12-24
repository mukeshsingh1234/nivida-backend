import { accountsEndpoints } from './modules/accounts';
import { adminEndpoints } from './modules/admin';
import { collectorEndpoints } from './modules/collector';
import { matcherEndpoints } from './modules/matcher';
import { notifierEndpoints } from './modules/notifier';
import { buildOpenApi } from './shared/utils/openapi';

/** The OpenAPI document of the whole API, served at /api/v1/docs/openapi.json. */
export const createApiDocument = (version: string) =>
  buildOpenApi(
    [
      ...accountsEndpoints,
      ...matcherEndpoints,
      ...notifierEndpoints,
      ...collectorEndpoints,
      ...adminEndpoints,
    ],
    version,
  );
