'use strict';
/*
 * 数据控制（AI 训练开关、导出个人数据 ZIP；刻意不开放「重置 Muse VM」防毁灭性误操作）
 */

async function getTrainingOptIn(conn) {
  return await conn.call('product_improvements.get', {});
}

async function setTrainingOptIn(conn, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是 boolean');
  return await conn.call('product_improvements.set', { training_enabled: enabled });
}

async function exportData(conn, opts = {}) {
  if (!opts.outputPath) throw new Error('请指定导出文件路径 outputPath（CLI: --out <path.zip>）');
  return await conn.download('dyi.export', {}, {
    outputPath: opts.outputPath,
    timeoutMs: opts.timeoutMs ?? 120000,
  });
}

module.exports = {
  getTrainingOptIn,
  setTrainingOptIn,
  exportData,
};
