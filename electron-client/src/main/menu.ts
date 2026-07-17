/**
 * Application menu — the native top menu bar (文件 / 编辑 / 视图 / 账户 / 窗口).
 *
 * 登录信息 (email + 登出) 放在「账户」菜单里, 类似 IntelliJ IDEA 把账号塞
 * 进顶部 chrome 而不是主视图。auth 状态变化时由 main/index.ts 重建菜单。
 *
 * 保留标准 role (cut/copy/paste、cmd+Q、devtools 等), 否则会丢原生编辑快捷键。
 */

import { app, Menu, type MenuItemConstructorOptions } from 'electron';

export interface AppMenuState {
  email: string | null;
  onLogout: () => void;
}

export function buildAppMenu(state: AppMenuState): Menu {
  const isMac = process.platform === 'darwin';
  const { email, onLogout } = state;

  const accountSubmenu: MenuItemConstructorOptions[] = email
    ? [
        { label: email, enabled: false },
        { type: 'separator' },
        {
          label: '登出',
          accelerator: 'CmdOrCtrl+Shift+L',
          click: () => onLogout(),
        },
      ]
    : [{ label: '未登录', enabled: false }];

  const template: MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: 'Open Context',
      submenu: [
        { role: 'about', label: '关于 Open Context' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Open Context' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: '退出 Open Context' },
      ],
    });
  }

  template.push({
    label: '文件',
    submenu: [isMac ? { role: 'close' } : { role: 'quit' }],
  });

  template.push({
    label: '编辑',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ],
  });

  template.push({
    label: '视图',
    submenu: [
      { role: 'reload' },
      { role: 'forceReload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  });

  template.push({
    label: '账户',
    submenu: accountSubmenu,
  });

  template.push({
    label: '窗口',
    submenu: isMac
      ? [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          { role: 'front' },
        ]
      : [{ role: 'minimize' }, { role: 'close' }],
  });

  if (!isMac) {
    template.push({
      label: '帮助',
      submenu: [
        {
          label: '关于 Open Context',
          click: () => app.showAboutPanel(),
        },
      ],
    });
  }

  return Menu.buildFromTemplate(template);
}
