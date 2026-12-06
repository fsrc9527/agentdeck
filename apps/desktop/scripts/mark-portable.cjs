const { writeFile } = require("node:fs/promises");
const { join } = require("node:path");

module.exports = ({ appOutDir }) => writeFile(join(appOutDir, "portable.flag"), "");
