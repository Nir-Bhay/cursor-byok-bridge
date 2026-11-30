/**
 * aiserver.v1.AiService — core AI service

 *
 * Cursor’s largest service (183 methods), hosting almost all AI capabilities:

 *   - Model management: AvailableModels, GetDefaultModel, CheckQueuePosition

 *   - Dialogue: StreamChat, StreamChatTryReallyHard, StreamComposer, StreamEdit

 *   - Completion: StreamCpp, StreamNextCursorPrediction, CppConfig, CppAppend

 *   - Agent: InterfaceAgentInit, StreamInterfaceAgentStatus
 *   - Tasks: TaskInit, TaskInfo, TaskStreamLog, TaskSendMessage

 *   - Knowledge Base: KnowledgeBaseList, KnowledgeBaseAdd, AvailableDocs

 *   - Configuration: ServerTime, HealthCheck, CppConfig, CppEditHistoryStatus

 *   - Telemetry: ReportClientNumericMetrics, UpdateVscodeProfile, ReportFeedback

 *
 * Transport: backendUrl (api2.cursor.sh)
 *   Some methods have independent transport coverage:

 *     - streamNextCursorPrediction, getCppEditClassification, streamCpp → geoCppTransport
 *     - cppConfig → cppConfigTransport
 *     - cppEditHistoryAppend, cppAppend → telemTransport
 *     - streamStt, streamBugBotAgentic, streamUiBestOfNJudge → agenticComposerTransport
 *
 * Interception strategy (in conjunction with ~/.ccursor/routes.json redirect whitelist):

 *   - AvailableModels: dual source merge (upstream official subscription + local BYOK providers.json)

 *   - StreamChat / StreamUiApply / other methods covered by the whitelist: handled by each stream implementation

 *   - Methods not included in the whitelist: will not come to us, go directly to the official

 */
import type { ConnectRouter } from '@connectrpc/connect'
import { create } from '@bufbuild/protobuf'
import {
  AiService,
  AvailableModelsResponse_FeatureModelConfigSchema,
  AvailableModelsResponse_ModelPickerDisplayConfigurationSchema,
  AvailableModelsResponse_ModelPickerDisplayConfiguration_RoutedModelViewConfigSchema,
  AvailableModelsResponseSchema,
} from '../../gen/aiserver_v1_pb'
import {
  addKnowledgeItem,
  listKnowledgeItems,
  removeKnowledgeItem,
  updateKnowledgeItem,
} from '../../config/knowledgeBaseStore'
import { buildByokAvailableModels } from '../../handlers/models/byokModelBuilder'
import { enabledModelEntries } from '../../handlers/models/requestedModelId'
import { logger } from '../../logger'

/**
 * In BYOK ON mode, if the client can hit us here, it means that the white list is in effect.

 * Directly return the integrated local BYOK model list in providers.json and no longer merge the upstream.

 *
 * In BYOK OFF mode, the whitelist does not contain AvailableModels, and this handler will not be called at all——

 * The client directly gets the official real subscription list.

 */
async function handleAvailableModels() {
  const byok = buildByokAvailableModels()
  logger.info({ count: byok.length }, '[MODEL] availableModels (BYOK only)')
  return create(AvailableModelsResponseSchema, {
    models: byok,
    modelNames: byok.map(m => m.name),
    // The feature config is given to an empty stub. When the Cursor client encounters an empty config, it will use the built-in default behavior.

    composerModelConfig: create(AvailableModelsResponse_FeatureModelConfigSchema, {}),
    cmdKModelConfig: create(AvailableModelsResponse_FeatureModelConfigSchema, {}),
    backgroundComposerModelConfig: create(AvailableModelsResponse_FeatureModelConfigSchema, {}),
    // subagentModelConfigs: map<string, FeatureModelConfig>
    // Provide the explore entry to have Settings > Subagents display the "Explore subagent model" selector

    subagentModelConfigs: {
      explore: create(AvailableModelsResponse_FeatureModelConfigSchema, {}),
    },
    // displayConfiguration — Overrides the official configuration of the client's localStorage cache:

    //   routedModelViewConfig.hideRoutedModelView = true
    //     → Auto toggle is not displayed (routedModelViewToNamedViewToggle does not exist)

    //     → Even if modelName="default" (Auto), picker falls back to named-model list

    //   When BYOK OFF, this handler is not called, the official server returns the configuration containing Auto, and automatically recovers.

    displayConfiguration: create(AvailableModelsResponse_ModelPickerDisplayConfigurationSchema, {
      routedModelViewConfig: create(AvailableModelsResponse_ModelPickerDisplayConfiguration_RoutedModelViewConfigSchema, {
        hideRoutedModelView: true,
      }),
    }),
    useModelParameters: true,
  })
}

/**
 * GetDefaultModel — Push the BYOK default model from providers.json to Composer + Cmd+K.

 *
 * Client logic: nextDefaultSetDate > lastDefaultModelSetDate → setDefaultModel(model)

 * Return empty {} = do not push (client retains last selection).

 *
 * The candidate set must be consistent with the enabled set issued by AvailableModels —— isModelDefaultOn,

 * Otherwise, models that are not enabled in the selector will be pushed to the default model.

 */
export async function handleGetDefaultModel() {
  // It shares the same selection function (requestedModelId.ts) with the "default" placeholder name mapping, and both places always point to the same model.

  const all = enabledModelEntries()
  const first = all[0]
  if (!first)
    return {}
  const thinkingModel = all.find(x => x.model.thinking)
  return {
    model: first.model.id,
    thinkingModel: thinkingModel?.model.id ?? '',
    maxMode: false,
    nextDefaultSetDate: String(Date.now()),
  }
}

export default (router: ConnectRouter) => {
  router.service(AiService, {
    serverTime: async () => ({
      receiveTimestamp: Date.now(),
      transmitTimestamp: Date.now(),
    }),

    availableModels: handleAvailableModels,

    getDefaultModel: handleGetDefaultModel,
    getDefaultModelNudgeData: async () => ({ nudgeDate: '0' }),
    cppConfig: async () => ({
      isOn: true,
      isGhostText: true,
      shouldLetUserEnableCppEvenIfNotPro: true,
    }),
    cppEditHistoryStatus: async () => ({ on: true, onlyIfExplicit: true }),
    availableDocs: async () => ({ docs: [] }),

    // ── KnowledgeBase (Settings page "User Rules") ──

    // The official server stores items in the user account cloud, and BYOK uses local knowledge-base.json instead.

    // The parseRunRequest side will combine these items into userRules every time the Agent requests it.

    // Let the client set the page filling rules to actually affect the Agent.

    knowledgeBaseList: async () => {
      const items = listKnowledgeItems()
      return {
        success: true,
        allResults: items.map(it => ({
          id: it.id,
          knowledge: it.knowledge,
          title: it.title,
          createdAt: it.createdAt,
          isGenerated: it.isGenerated,
        })),
      }
    },
    knowledgeBaseAdd: async (req) => {
      const item = await addKnowledgeItem({
        knowledge: req.knowledge ?? '',
        title: req.title ?? '',
      })
      return { success: true, id: item.id }
    },
    knowledgeBaseUpdate: async (req) => {
      const ok = await updateKnowledgeItem(req.id ?? '', {
        knowledge: req.knowledge ?? undefined,
        title: req.title ?? undefined,
      })
      return { success: ok }
    },
    knowledgeBaseRemove: async (req) => {
      const ok = await removeKnowledgeItem(req.id ?? '')
      return { success: ok }
    },

    reportClientNumericMetrics: async () => ({}),
    updateVscodeProfile: async () => ({}),
  })
}
