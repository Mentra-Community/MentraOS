const {withIntune} = require("./plugin/withIntune")

// The module's prebuild changes: Microsoft's Intune App SDK (see plugin/withIntune.js).
module.exports = function withEntraAuth(config) {
  return withIntune(config)
}
