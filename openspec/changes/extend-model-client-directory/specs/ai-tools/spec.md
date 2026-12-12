## ADDED Requirements

### Requirement: 扩展模型客户端目录
系统 SHALL 在模型目录和命令搜索中提供六个新增客户端的专属模型配置管理，并保留原十个客户端和已有可见性选择。

#### Scenario: 选择新增客户端
- **WHEN** 用户从模型目录或命令搜索选择 DeepSeek Harness、Kimi Code、Antigravity、Oh My Pi、Copilot CLI 或 WorkBuddy
- **THEN** 显示该客户端配置状态和与其能力相符的操作，不发送模型请求，不自动修改文件，不展示未实现的路由或验证状态

#### Scenario: 显式应用配置
- **WHEN** 用户确认将模型连接应用到所选客户端
- **THEN** 仅写入目标配置，保留无关内容，不在摘要中暴露密钥，提示重载要求

#### Scenario: 外部修改或不支持的格式
- **WHEN** 目标配置在查看后被外部修改，或无法安全更新
- **THEN** 阻止覆盖，保留原内容并提示用户重新读取或在对应客户端中处理
