import { useEffect, useState } from 'react'

const STORAGE = 'longcarve.theme'
const LINK_ID = 'longcarve-theme'

/**
 * 皮肤来自插件：/api/plugins/themes 列出已安装插件声明的 CSS 文件，
 * Board 只负责把选中的那个 <link> 挂上，不内置任何配色。
 */
export default function ThemePicker() {
  const [themes, setThemes] = useState([])
  const [active, setActive] = useState(() => localStorage.getItem(STORAGE) || '')

  useEffect(() => {
    fetch('/api/plugins/themes')
      .then((response) => response.json())
      .then((data) => setThemes(data.themes || []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    let link = document.getElementById(LINK_ID)
    const chosen = themes.find((theme) => theme.css_url === active)
    if (!chosen) {
      link?.remove()
      localStorage.removeItem(STORAGE)
      return
    }
    if (!link) {
      link = document.createElement('link')
      link.id = LINK_ID
      link.rel = 'stylesheet'
      document.head.appendChild(link)
    }
    link.href = chosen.css_url
    localStorage.setItem(STORAGE, active)
  }, [active, themes])

  if (!themes.length) return null
  return (
    <label className="theme-pick" title="皮肤来自插件；卸载插件后自动回到默认">
      <span>皮肤</span>
      <select value={active} onChange={(event) => setActive(event.target.value)}>
        <option value="">校对桌</option>
        {themes.map((theme) => (
          <option key={`${theme.plugin}:${theme.id}`} value={theme.css_url}>
            {theme.label}
          </option>
        ))}
      </select>
    </label>
  )
}
