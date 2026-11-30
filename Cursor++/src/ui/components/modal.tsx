/**
 * Universal Modal component - floating top-level dialog box, reusable.

 *
 * showExpr: Alpine expression control display (such as "$store.app.searchDialogOpen")

 * title: title text

 */
export function Modal({ showExpr, title, children }: { showExpr: string, title: string, children: any }) {
  return (
    <div class="modal-backdrop" x-show={showExpr} x-cloak {...{ 'x-on:click.self': `${showExpr} = false` }}>
      <div class="modal-dialog">
        <div class="modal-header">
          <span class="modal-title">{title}</span>
          <button class="modal-close" x-on:click={`${showExpr} = false`}>&times;</button>
        </div>
        <div class="modal-body">
          {children}
        </div>
      </div>
    </div>
  )
}
