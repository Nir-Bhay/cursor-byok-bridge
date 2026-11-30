/** Webview entry — Alpine.js initialization */

import type { Alpine as AlpineType } from 'alpinejs'
import Alpine from 'alpinejs'
import { initApp } from './app'

initApp(Alpine as unknown as AlpineType)
Alpine.start()
