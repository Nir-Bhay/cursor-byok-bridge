/**
 * Root layout — Hono JSX generates complete HTML, embedded Alpine directives + webview JS

 *
 * renderHtml(webviewJs) is called once on the extension host side,

 * The generated HTML string is assigned to webview.html, and Alpine.js takes over all interaction.

 */
import { Banner } from './banner'
import { Footer } from './footer'
import { Providers } from './providers'
import { WebToolsButton, WebToolsDialog } from './search-section'
import { Server } from './server'
import { styles } from './styles'
import { ToastContainer } from './toast'

function Layout({ webviewJs, codiconUri }: { webviewJs: string, codiconUri?: string }) {
  const codiconCss = codiconUri
    ? `@font-face { font-family: 'codicon'; font-display: block; src: url('${codiconUri}') format('truetype'); }
       .codicon { font-family: 'codicon'; font-size: 14px; line-height: 1; display: inline-block; -webkit-font-smoothing: antialiased; }
       .codicon::before { display: inline-block; }
       .codicon-eye::before { content: "\\ea70"; }
       .codicon-eye-closed::before { content: "\\eae7"; }`
    : ''

  return (
    <html>
      <head>
        <meta charset="UTF-8" />
        <style>{codiconCss + styles}</style>
      </head>
      <body x-data>
        <Banner />

        <h3>
          <span>Server</span>
          <span
            style="float:right;font-size:0.85em;font-weight:500;color:var(--vscode-descriptionForeground)"
            {...{ 'x-effect': '$el.textContent = \'v\' + ($store.app.state?.version || \'\')' }}
          >
          </span>
        </h3>
        <Server />

        <h3>
          <span>Providers</span>
          <span class="h3-actions">
            <WebToolsButton />
            <button class="tiny" x-on:click="$store.app.addProvider()">+ Add</button>
          </span>
        </h3>
        <Providers />

        <WebToolsDialog />

        <Footer />
        <ToastContainer />

        <script dangerouslySetInnerHTML={{ __html: webviewJs }} />
      </body>
    </html>
  )
}

/** Generate a complete HTML string (called on the extension host side) */

/** Generate a complete HTML string (called on the extension host side) */

export function renderHtml(webviewJs: string, codiconUri?: string): string {
  const html = (<Layout webviewJs={webviewJs} codiconUri={codiconUri} />).toString()
  return `<!DOCTYPE html>${html}`
}
