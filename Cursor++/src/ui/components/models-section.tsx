import { ModelCard } from './model-card'

/** Models subarea — within provider accordion body */

export function ModelsSection() {
  return (
    <div class="models-section" style="position:relative">
      {/* Loading mask */}

      <template {...{ 'x-if': '$store.app.remoteModels[p.id] && $store.app.remoteModels[p.id].loading' }}>
        <div class="models-loading-overlay">
          <span class="models-loading-spinner">Fetching models...</span>
        </div>
      </template>

      <div class="models-header">
        <span
          class="models-title"
          {...{ 'x-text': '\'Models (\' + ($store.app.getDraft(p.id).models || []).length + \')\'' }}
        >
        </span>
        <span class="models-header-actions">
          <button class="tiny secondary" {...{ 'x-on:click': '$store.app.fetchRemoteModels(p.id)' }}>↓ Fetch</button>
          <button class="tiny secondary" {...{ 'x-on:click': '$store.app.addModel(p.id)' }}>+ Add Model</button>
        </span>
      </div>

      {/* Remote models results panel */}

      <template {...{ 'x-if': '$store.app.remoteModels[p.id] && $store.app.remoteModels[p.id].models && $store.app.remoteModels[p.id].models.length > 0' }}>
        <div class="remote-models-panel">
          <div class="remote-models-header">
            <span
              class="remote-models-title"
              {...{ 'x-text': '\'Available (\' + $store.app.getFilteredRemoteModels(p.id).length + \'/\' + $store.app.remoteModels[p.id].models.length + \')\'' }}
            >
            </span>
            <button class="tiny ghost" {...{ 'x-on:click': '$store.app.dismissRemoteModels(p.id)' }}>✕</button>
          </div>
          <div style="padding: 4px 6px;">
            <input
              type="text"
              placeholder="Filter models..."
              style="width: 100%; font-size: 11px; padding: 3px 6px;"
              {...{
                'x-bind:value': '$store.app.remoteFilter[p.id] || \'\'',
                'x-on:input': '$store.app.remoteFilter[p.id] = $event.target.value',
              }}
            />
          </div>
          <div class="remote-models-list">
            <template {...{ 'x-for': 'rm in $store.app.getFilteredRemoteModels(p.id)', 'x-bind:key': 'rm.id' }}>
              <div
                class="remote-model-item"
                style="display:flex;justify-content:space-between;align-items:center;"
                {...{
                  'x-on:click': '$store.app.applyRemoteModel(p.id, rm.id)',
                }}
              >
                <span x-text="rm.id" style="overflow:hidden;text-overflow:ellipsis;"></span>
                <span
                  x-show="$store.app.isModelAdded(p.id, rm.id)"
                  style="font-size:10px;opacity:0.75;margin-left:6px;flex-shrink:0;"
                >
                  ✓
                </span>
              </div>
            </template>
          </div>
        </div>
      </template>

      <template {...{ 'x-if': '!$store.app.getDraft(p.id).models || $store.app.getDraft(p.id).models.length === 0' }}>
        <div class="model-empty">
          No models. Click
          {' '}
          <b>+ Add Model</b>
          {' '}
          or
          {' '}
          <b>↓ Fetch</b>
          {' '}
          to get started.
        </div>
      </template>
      <template {...{ 'x-for': 'm in ($store.app.getDraft(p.id).models || [])', 'x-bind:key': 'm.id' }}>
        <ModelCard />
      </template>
    </div>
  )
}
