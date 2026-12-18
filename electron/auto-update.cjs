// Automatic updates through electron-updater. Active only in the installed app.
// An update failure is only logged: it must never take the app down.
function setupAutoUpdate({ isPackaged, log = () => {} }) {
  if (!isPackaged) return null;
  try {
    const { autoUpdater } = require('electron-updater');
    // The repository is private: set GH_TOKEN for the updater or publish the
    // releases somewhere public (see README, "Gerar o instalador").
    if (process.env.GH_TOKEN) autoUpdater.addAuthHeader(`Bearer ${process.env.GH_TOKEN}`);
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = {
      info: (m) => log(String(m)),
      warn: (m) => log(`warn: ${m}`),
      error: (m) => log(`error: ${m}`),
      debug: () => {},
    };
    autoUpdater.on('error', (err) => log(`error: ${err && err.message}`));
    autoUpdater.checkForUpdates().catch((err) => log(`check failed: ${err && err.message}`));
    return autoUpdater;
  } catch (err) {
    log(`updater disabled: ${err && err.message}`);
    return null;
  }
}

module.exports = { setupAutoUpdate };
