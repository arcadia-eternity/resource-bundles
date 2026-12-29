# Arcadia Eternity 官方资源聚合源

[公开索引](https://arcadia-eternity.github.io/resource-bundles/index.json) · [发行选版](official.lock.json) · [构建记录](https://github.com/arcadia-eternity/resource-bundles/actions/workflows/pages.yml)

这里托管按数据包声明选出的官方 PNG 和 SWF 原件，供批量下载使用。原 URL 保持可用。发布目录只包含一个索引和多个按 SHA-256 命名的 `.bin` 分片。多个数据包可以共用同一个源。

## 维护官方源

需要 Node.js 24 和 Git。执行下列命令复现已锁定的构建。

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run verify
```

已有客户端镜像时，可改用 `npm run build -- --mirror ../arcadia-eternity/packages/web-ui/.static-assets-cache`。仅复用原始摘要匹配的文件。构建报告中的 `overheadBytes` 是下载所有原件时索引和 ZIP 结构的字节开销，未计 HTTP 压缩和请求头。单文件分组和过大的原件直接读取原 URL。

更新随附选版时，用主仓对应发行提交的检出目录执行以下命令。

```sh
npm run lock -- ../arcadia-eternity
git diff -- official.lock.json
npm run build
npm run verify
```

1. `lock` 读取主仓 Git 提交中的 `packs/bundled-releases.json`、`pnpm-lock.yaml` 和远征的 `standard-packages.json`。基础包与三个环境取正式版本，扩展取环境依赖与远征固定版本的并集。只含本地资源的 expedition-phantom 无需加入。相关 npm 归档全部固定 SHA-512，选版未变时保留原提交号。
2. `build` 先执行 `select`，读取已校验归档的 `arcadia.presentation` 和 `arcadiaSkins`。旧扩展缺少的原件摘要取自远征选版。不会安装或运行数据包。生成的 `.cache/selection.json` 只保留两个官方素材域名上的 PNG 和 SWF。
3. 对每份声明按 SHA-256 查找缓存。缺项从 [seer2-resource](https://github.com/arcadia-eternity/seer2-resource) 和 [seer2-pet-preview](https://github.com/arcadia-eternity/seer2-pet-preview) 的固定提交按路径稀疏检出。新文件可从已声明的官方地址补齐。批量更新素材后，可在 [materialize.mjs](scripts/materialize.mjs) 更新两个上游提交。任何摘要不符都会阻止该副本进入构建。
4. 相同摘要只打包一次，按包、皮肤和 URL 目录分组，保留声明顺序。临时目录内完成复核后替换本地 `public/`。将审阅过的锁文件或工具变更推送到 main，Pages 工作流重新构建、校验并发布。Git 不收录缓存、归档和分片。回滚可恢复上一份锁文件和工具版本重新构建。客户端若持有过期索引，旧片缺失时回到原 URL。

## 为其他数据包构建

可以直接使用仓库中的命令行工具。每个输入目录需要包含已构建的 `package.json` 和其中指向的表现或皮肤清单。仅从显式映射的目录读取声明引用的图片和 SWF，也可以用 `--cache DIR` 提供按原件摘要命名的文件。多个来源可以重复传入 `--origin`。

```sh
node tool/scripts/declared-bundles.mjs --ranges --origin https://cdn.example.org=../my-assets ./site ../pack-a ../pack-b
node tool/scripts/declared-bundles.mjs --verify ./site ../pack-a ../pack-b
```

支持 HTTP 单区间 Range 的站点可用 `--ranges` 生成 v2 索引。客户端能按连续缺项取片段。普通静态站点省略该选项生成 v1。两种索引都使用同一种无压缩 ZIP 分片。先上传分片再发布索引，提供无凭据跨域 GET，不重定向。数据包在 `package.json` 顶层设置 `"arcadiaBundleSources": ["https://assets.example.org/index.json"]` 即可声明自己的源。

工具快照来自 Arcadia Eternity 主仓，更新时执行 `npm run sync-tool -- ../arcadia-eternity` 并重跑测试。仓库内代码的 MIT 许可见 [LICENSE](LICENSE)，素材沿用各自来源的许可。
