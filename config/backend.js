// Public routing only. AppSecret and all server credentials stay on the server.
// Set mode to 'aliyun' to switch back to the Aliyun HTTPS backend (requires a
// registered domain — the temporary tunnel origin below can never pass review).
module.exports = Object.freeze({
  mode: 'cloud',
  apiOrigin: 'https://your-api.example.com'
});
