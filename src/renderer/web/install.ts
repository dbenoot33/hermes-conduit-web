// Runs before the app's first module, which reads `window.conduit` as it loads.
import { createWebBridge } from './bridge'

window.conduit = createWebBridge()
