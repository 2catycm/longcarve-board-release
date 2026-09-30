import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import App from './App.jsx'
import { queryClient, startPersisting } from './boardQuery.js'
import './styles.css'

// 先把上次缓存的看板灌进 QueryClient: 后端没起来 / 断网时,人打开就看到内容,不是空白。
// 数据标了 updatedAt=0(算"过期"),所以一挂载仍会去问后端,拿真的。
startPersisting()

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
)
