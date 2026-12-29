# OpenMAIC 备课能力补齐项

## 一、素材上传做课件

1. 视频关键帧像素进 vision（高）
   - 现状与缺口：视频只以转写＋关键帧描述/OCR 文字进 prompt，关键帧像素作 vision 附件代码未见（lib/server/generation/steps/material-analysis.ts:163-171）。
   - 验收判据：上传视频后模型可基于关键帧画面生成课件页，有真机截图与调用日志。

2. 工作台 agent 直读素材像素（中）
   - 现状与缺口：read_material 只回文本，图片/音视频回 unsupported_kind（lib/server/agent-runtime/material-tools.ts:1196-1204）；现只能 use_material_media＋patch_stage 贴原件（lib/server/agent-runtime/material-media.ts:60,163-169）。
   - 验收判据：对话中 agent 可依据上传图片内容讲解或修改课件页。

3. 图片 vision 上限与体积降级评估（低）
   - 现状与缺口：MAX_VISION_IMAGES=20（lib/constants/generation.ts:10），超体积丢弃降级纯文本（lib/server/generation/vision-images.ts:106-111），单文件上限 50MB（lib/server/agent-runtime/config.ts:77,79）。
   - 验收判据：超限场景有明确提示，不静默丢图。

## 二、已有课件 agent 微调

4. 服务端课件快照与回滚（高）
   - 现状与缺口：undo/redo 时间线在客户端内存、≤100 步（lib/edit/course-timeline.ts:1-30，MAX_TIMELINE_STEPS:21），服务端旧版本回滚 API 代码未见；document_scene_revision/document_stage_revision 仅写入计数器（packages/@openmaic/storage/src/document/pg.ts:290-295）。
   - 验收判据：agent 改写后可按版本回滚到改写前，刷新与换设备均有效。

5. 已有课件入口层归属校验（中）
   - 现状与缺口：POST /api/agent/sessions 创建会话仅验 existingCourse/stageId 格式，归属校验推迟（app/api/agent/sessions/route.ts:103-106），实际把关在工具侧 stageAccess（lib/server/agent-runtime/runner.ts:1986-1996）。
   - 验收判据：跨 owner 的 stageId 在会话创建即被拒。

6. 以已有课件为基底整体重生成的外部 API（中）
   - 现状与缺口：POST /api/generate-classroom 只收 requirement 与 materialIds（app/api/generate-classroom/route.ts:1-13,44-56），全仓无 update/patch 型外部生成 API。
   - 验收判据：可指定现有课件作基底整体重做并保持 owner 隔离。

7. skill 文档补编辑与微调 API（低）
   - 现状与缺口：skills/openmaic/SKILL.md:96,116 只记载三个生成接口，未收录 patch_stage/edit_deck/generate_scene 与 PUT /api/stages/[id]。
   - 验收判据：外部调用方可按文档完成课件微调。

## 三、生图/视频模型

8. 配置 image/video provider 并实测真调用（高）
   - 现状与缺口：仓内 openmaic.yml 全文仅配 llm/agent/tts，无 image/video slot；示例 openmaic.example.yml:139-148 为 image: openai-image:gpt-image-2、video: null；生图 11 adapter（lib/server/media/image-registry.ts:80-154）、生视频多 adapter（lib/server/media/video-registry.ts:76-168）均为真调用链；generate_image 常驻、generate_video 仅在配视频 provider 时注册（lib/server/agent-runtime/course-tools.ts:250-251,304-305）。
   - 验收判据：配置后 agent 生成图片与视频并经 patch_stage 插入课件页，真机截图与用量记录齐备。

9. 生视频异步占位落页链路实测（中）
   - 现状与缺口：generate_video 异步返回 gen_vid_ 占位（lib/server/agent-runtime/generate-video.ts:887-888）。
   - 验收判据：占位最终被真实视频替换，失败有可见状态，无残留占位。

10. 核对 workspace DB 模型配置（中）
    - 现状与缺口：本轮未查 workspace DB 中的 image/video provider 配置，未实测。
    - 验收判据：记录实际启用项与未启用项，与 openmaic.yml 口径一致。

10 项均为 2026-12-29 静态读码结论，未起服务实调。

## 四、本周工作（2026-12-29 起）

账号体系主线五步，总目标：老师各自注册登录、各自独立空间，一名老师看不到另一名老师的课件、对话、板书与生成任务，替换当前单用户模式（owner=local、无访问码，任何能连上的人都共享同一空间）。

11. 账号与会话底座（约 1 天）
    - 目标：新增账号表、密码哈希（scrypt）、登录会话表与签名 cookie，接入 OpenMAIC 预留的 host 认证扩展点；密码比对用定时安全比较，避免时序侧信道；会话表记录签发时间、失效时间与登录设备标识，便于后续踢下线与审计。
    - 验收判据：账号与会话落库，定时安全比对生效，会话表三字段齐备。

12. 认证接口与入口（约 1.5 天）
    - 目标：新增注册、登录、登出、当前用户接口与老师账号开通入口，补登录页与注册页；复用现有限速器、HMAC cookie 工具与工作台已有的登录、登出界面接缝；接口统一返回中文错误文案，覆盖账号不存在、密码错误、账号被停用三类。
    - 验收判据：四接口与两页可走通，三类中文错误文案逐一出现，限速器口径生效。

13. 空间绑定与老数据认领（约 1 天）
    - 目标：把登录身份绑定到 owner_id，复用现有认领接口将本机既有内容一键归到首个老师账号。
    - 验收判据：认领前做一次数据快照；认领后抽查课程库、文档、素材、黑板、生成任务、会话、视频导出各分区行数与归属一致。

14. 配置互斥与身份约束（约 0.5 天）
    - 目标：账号模式与单用户、共享团队、匿名访问码互斥，启动时校验，防止误配成全站放行；现有身份头扫描约束继续通过；新增配置项写入部署文档与启动脚本。
    - 验收判据：互斥配置启动即报错，身份头扫描约束不回归，新增配置项在部署文档与启动脚本中可查。

15. 双老师验收（约 0.5 天）
    - 目标：两名老师各自注册登录、各建课件与对话，验证隔离与会话生命周期。
    - 验收判据：两名老师互不可见；匿名访问被拒；登出后会话失效；重启后会话与数据仍在；老内容认领后归属正确；并发登录与重复注册按限速器口径判定。

本周并行重点三条：

16. 服务端课件快照与回滚（高）
    - 目标：现有 undo/redo 时间线在客户端内存、不超过 100 步，服务端旧版本回滚接口未见；补服务端版本快照与回滚，使 agent 微调后刷新或换设备仍能恢复。
    - 验收判据：agent 改写后可按版本回滚到改写前，刷新与换设备均有效。

17. 视频关键帧像素进视觉模型（高）
    - 目标：视频素材目前只以转写与关键帧文字描述进入生成流程，agent 看不到画面；补关键帧像素作为视觉输入，使上传视频能真正用于做课件。
    - 验收判据：上传视频后模型可基于关键帧画面生成课件页，有真机截图与调用日志。

18. 生图与生视频模型配置并实测（高）
    - 目标：代码已接入 11 个生图 adapter 与多个生视频 adapter，本部署配置只开了对话、agent 与语音模型；补 image/video 配置与真实调用实测。
    - 验收判据：配置后 agent 生成图片与视频并经 patch_stage 插入课件页，真机截图与用量记录齐备。
