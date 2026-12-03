import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import App from './App.jsx'
import { AuthGate, AuthProvider } from './auth.jsx'
import { queryClient, startPersisting } from './boardQuery.js'
// 伪代码渲染需要 katex(行内数学)与 pseudocode 自带样式。放在 styles.css 之前,
// 让本仓的主题覆盖优先生效。
import 'katex/dist/katex.min.css'
import 'pseudocode/build/pseudocode.min.css'
import './styles.css'

// 先把上次缓存的看板灌进 QueryClient: 后端没起来 / 断网时,人打开就看到内容,不是空白。
// 数据标了 updatedAt=0(算"过期"),所以一挂载仍会去问后端,拿真的。
startPersisting()

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <AuthGate>
          <App />
        </AuthGate>
      </AuthProvider>
    </QueryClientProvider>
  </React.StrictMode>,
)
