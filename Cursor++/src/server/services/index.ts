/**
 * Service registration portal — 27 ConnectRPC services

 *
 * Classification by use:

 *   core/ — core AI capabilities (AiService, ChatService, AgentService, BackgroundComposer, Bidi, Replay)

 *   completion/ — code completion (CppService, CmdKService, FileSyncService)

 *   account/ — Account/Settings (DashboardService, AuthService, InAppAdService)

 *   telemetry/ — telemetry/events (Analytics, Metrics, Profiling, Trace, *EventService)

 *   infra/ — Infrastructure (ServerConfig, Network, Health)

 *   repo/ — code repository (Repository, GitIndex, Upload)

 *   mcp/        — MCP (MCPRegistryService)
 *
 * Transport distribution:

 *   api2 (BYOK interception) — core/, account/, telemetry/ most, infra/ServerConfig+Network, completion/Cpp

 *   api5 (BYOK interception) — core/AgentService, infra/HealthService

 *   repo42 (not intercepted) — repo/*

 *   api3 (no interception) — completion/CmdKService

 *   geoCpp (no interception) — completion/FileSyncService

 *   bcProxy (BYOK stub) — core/BackgroundComposerService
 */
import type { ConnectRouter } from '@connectrpc/connect';

// core
import AiService from './core/AiService';
import ChatService from './core/ChatService';
import AgentService from './core/AgentService';
import BackgroundComposerService from './core/BackgroundComposerService';
import BidiService from './core/BidiService';
import ReplayChatService from './core/ReplayChatService';

// completion
import CppService from './completion/CppService';
import CmdKService from './completion/CmdKService';
import FileSyncService from './completion/FileSyncService';

// account
import DashboardService from './account/DashboardService';
import AuthService from './account/AuthService';
import InAppAdService from './account/InAppAdService';

// telemetry
import AnalyticsService from './telemetry/AnalyticsService';
import MetricsService from './telemetry/MetricsService';
import ProfilingService from './telemetry/ProfilingService';
import WebProfilingService from './telemetry/WebProfilingService';
import TraceService from './telemetry/TraceService';
import ChatRequestEventService from './telemetry/ChatRequestEventService';
import ToolCallEventService from './telemetry/ToolCallEventService';
import PerformanceEventService from './telemetry/PerformanceEventService';

// infra
import ServerConfigService from './infra/ServerConfigService';
import NetworkService from './infra/NetworkService';
import HealthService from './infra/HealthService';

// repo
import RepositoryService from './repo/RepositoryService';
import GitIndexService from './repo/GitIndexService';
import UploadService from './repo/UploadService';

// mcp
import MCPRegistryService from './mcp/MCPRegistryService';

export default (router: ConnectRouter) => {
    // core
    AiService(router);
    ChatService(router);
    AgentService(router);
    BackgroundComposerService(router);
    BidiService(router);
    ReplayChatService(router);

    // completion
    CppService(router);
    CmdKService(router);
    FileSyncService(router);

    // account
    DashboardService(router);
    AuthService(router);
    InAppAdService(router);

    // telemetry
    AnalyticsService(router);
    MetricsService(router);
    ProfilingService(router);
    WebProfilingService(router);
    TraceService(router);
    ChatRequestEventService(router);
    ToolCallEventService(router);
    PerformanceEventService(router);

    // infra
    ServerConfigService(router);
    NetworkService(router);
    HealthService(router);

    // repo
    RepositoryService(router);
    GitIndexService(router);
    UploadService(router);

    // mcp
    MCPRegistryService(router);
};
