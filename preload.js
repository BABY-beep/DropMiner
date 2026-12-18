const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('api', {
    state: () => ipcRenderer.invoke('state'),
    logs: () => ipcRenderer.invoke('logs'),
    onState: callback => on('state', callback),
    onLog: callback => on('log', callback),
    onLoginStep: callback => on('login-step', callback),
    onNavigate: callback => on('navigate', callback),

    addAccount: (platform, existingId) => ipcRenderer.invoke('account:add', platform, existingId),
    cancelLogin: () => ipcRenderer.invoke('account:cancelLogin'),
    removeAccount: id => ipcRenderer.invoke('account:remove', id),
    pauseAccount: (id, paused) => ipcRenderer.invoke('account:pause', id, paused),
    viewStream: (id, on) => ipcRenderer.invoke('account:view', id, on),
    openStartupSettings: () => ipcRenderer.invoke('app:startupSettings'),
    openFreebie: id => ipcRenderer.invoke('freebie:open', id),
    markFreebie: (id, what) => ipcRenderer.invoke('freebie:mark', id, what),
    refreshFreebies: () => ipcRenderer.invoke('freebies:refresh'),
    refreshAccount: id => ipcRenderer.invoke('account:refresh', id),
    claimReady: (id, campaignId) => ipcRenderer.invoke('account:claimReady', id, campaignId),

    addGame: name => ipcRenderer.invoke('game:add', name),
    lookupGame: name => ipcRenderer.invoke('game:lookup', name),
    updateGame: (key, patch) => ipcRenderer.invoke('game:update', key, patch),
    removeGame: key => ipcRenderer.invoke('game:remove', key),
    setGameForAccount: (key, accountId, on) => ipcRenderer.invoke('game:account', key, accountId, on),
    moveGame: (key, delta) => ipcRenderer.invoke('game:move', key, delta),

    saveSettings: patch => ipcRenderer.invoke('settings:save', patch),
    pinCampaign: (platform, campaignId) => ipcRenderer.invoke('queue:pin', platform, campaignId),
    moveQueue: (key, delta) => ipcRenderer.invoke('queue:move', key, delta),
    clearQueue: () => ipcRenderer.invoke('queue:clear'),
    testDiscord: () => ipcRenderer.invoke('discord:test'),
    openExternal: url => ipcRenderer.invoke('open:external', url),
    openData: () => ipcRenderer.invoke('open:data'),
    exportLogs: () => ipcRenderer.invoke('logs:export'),
    reportError: message => ipcRenderer.send('log:window', String(message)),
    checkUpdate: () => ipcRenderer.invoke('update:check'),
    installUpdate: () => ipcRenderer.invoke('update:install')
});
