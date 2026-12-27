import { getDb, resetDatabase, DB_PATH } from './db.mjs';
import { importSeed } from './importer.mjs';
import { getOverview, getReportCompare } from './repo.mjs';
import { runAudit } from './audit.mjs';

const cmd = process.argv[2] ?? 'seed';

function printOverview(label) {
  const o = getOverview();
  console.log(`\n${label}`);
  console.log(`  应有任务 ${o.expected}｜有效完成 ${o.valid}｜异常 ${o.anomaly}｜完成率 ${(o.completion_rate * 100).toFixed(2)}%`);
  console.log(`  提及率 ${o.mention_rate === null ? '-' : (o.mention_rate * 100).toFixed(2) + '%'}｜报表声称完成 ${o.reported.completed}（差 ${o.reported.gap}）`);
}

if (cmd === 'init') {
  getDb();
  console.log(`数据库已初始化：${DB_PATH}`);
} else if (cmd === 'seed') {
  getDb();
  const result = importSeed();
  console.log(`导入完成：新增 ${result.total_inserted} 行，重复跳过，rejected ${result.rejected.length} 条`);
  console.log(JSON.stringify(result.counts, null, 2));
  printOverview('数据概览：');
  if (result.rejected.length) {
    console.log('\n被拒绝的样本（最多 10 条）：');
    for (const r of result.rejected.slice(0, 10)) console.log(`  - [${r.collection}] ${r.id}: ${r.reason}`);
  }
} else if (cmd === 'reset') {
  getDb();
  resetDatabase();
  const imp = importSeed();
  const audit = runAudit();
  console.log(`已重置并重新导入：${imp.total_inserted} 行`);
  printOverview('数据概览：');
  console.log(`巡检：${audit.run_id}｜主因异常 ${audit.summary.primary_findings}｜findings ${audit.summary.findings}`);
  console.log(`报表核对：${getReportCompare().inconsistent} 行不一致`);
} else {
  console.log('用法：node src/cli.mjs [init|seed|reset]');
  process.exit(1);
}
