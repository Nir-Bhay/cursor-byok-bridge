/**
 * Compatible shims - historical code references ./routes takes the routes.json path or loads content.

 *
 * The actual implementation has been migrated to:

 *   - config/paths.ts - path constants

 *   - config/routesStore.ts - single atomic read and write

 *   - data/defaults.ts - default values

 */
export { getRoutesFilePath } from './config/paths'
export { loadRoutes } from './config/routesStore'
export type { RoutesConfig } from './data/defaults'
