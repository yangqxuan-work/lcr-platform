import type { PartMessages } from "./types";

// 接口错误码对应的用户提示，键为 err.<错误码>。每行依次是：简体、繁体、英文。
const ROWS: Array<[string, string, string, string]> = [
  ["invalid_credentials", "邮箱或密码不正确", "電子郵件或密碼不正確", "Incorrect email or password"],
  ["account_pending", "账号还在等待管理员审核，通过后就能登录", "帳號仍在等待管理員審核，通過後即可登入", "Your account is awaiting admin approval. You can sign in once it is approved."],
  ["account_disabled", "账号已停用，请联系管理员", "帳號已停用，請聯絡管理員", "This account has been disabled. Please contact an admin."],
  ["too_many_attempts", "尝试次数过多，请{wait}后再试", "嘗試次數過多，請{wait}後再試", "Too many attempts. Try again in {wait}."],
  ["registration_closed", "暂不开放注册，请联系管理员开通账号", "暫不開放註冊，請聯絡管理員開通帳號", "Registration is closed. Please contact an admin to get an account."],
  ["invite_required", "请填写邀请码", "請填寫邀請碼", "Enter an invite code"],
  ["invite_invalid", "邀请码无效、已过期或已用完", "邀請碼無效、已過期或已用完", "The invite code is invalid, expired or used up"],
  ["email_domain_not_allowed", "这个邮箱域名不能注册", "這個電子郵件網域不能註冊", "This email domain cannot be used to register"],
  ["email_taken", "这个邮箱已经注册过，请直接登录", "這個電子郵件已經註冊過，請直接登入", "This email is already registered. Please sign in."],
  ["invalid_email", "邮箱格式不正确", "電子郵件格式不正確", "Invalid email format"],
  ["invalid_display_name", "请填写姓名，最多 {max} 个字", "請填寫姓名，最多 {max} 個字", "Enter your name, up to {max} characters"],
  ["weak_password", "密码至少 {min} 位，不能全是同一个字符、不能和邮箱前缀相同，也不能是常见的弱密码", "密碼至少 {min} 位，不能全是同一個字元、不能和電子郵件前綴相同，也不能是常見的弱密碼", "Password must be at least {min} characters, not one repeated character, not the same as your email prefix, and not a common weak password"],
  ["untrusted_origin", "页面地址不对，请用管理员提供的地址打开", "頁面網址不對，請用管理員提供的網址開啟", "Wrong page address. Open the address your admin provided."],
  ["unauthenticated", "登录已失效，请重新登录", "登入已失效，請重新登入", "Your session has expired. Please sign in again."],
  ["bad_request", "填写的内容格式不对", "填寫的內容格式不對", "The submitted content is not in the right format"],
  ["not_found", "请求的接口不存在", "請求的介面不存在", "The requested endpoint does not exist"],
  ["internal_error", "服务出错了，请稍后再试", "服務發生錯誤，請稍後再試", "Something went wrong on the server. Please try again later."],
  ["forbidden", "需要管理员权限", "需要管理員權限", "Admin permission required"],
  ["user_not_found", "账号不存在", "帳號不存在", "Account not found"],
  ["invite_not_found", "邀请码不存在", "邀請碼不存在", "Invite code not found"],
  ["cannot_change_self", "不能在后台修改自己的账号，请换另一位管理员操作", "不能在後台修改自己的帳號，請換另一位管理員操作", "You cannot change your own account in the admin console. Ask another admin."],
  ["invalid_domain", "邮箱域名格式不对，例如 example.com", "電子郵件網域格式不對，例如 example.com", "Invalid email domain format, e.g. example.com"],
  ["network_error", "连不上服务，请检查网络或稍后再试", "連不上服務，請檢查網路或稍後再試", "Cannot reach the service. Check your network or try again later."],
  ["email_required", "请填写邮箱", "請填寫電子郵件", "Enter your email"],
  ["password_required", "请填写密码", "請填寫密碼", "Enter your password"],
  ["invalid_api_key", "Key 格式不对", "Key 格式不對", "Invalid key format"],
  ["key_test_failed", "用这把 Key 调用模型失败，请检查后重新填写", "用這把 Key 呼叫模型失敗，請檢查後重新填寫", "Calling the model with this key failed. Check it and enter it again."],
  ["key_group_not_found", "这个模型服务在设置里已经不存在了，请到「设置 → 模型」里看看", "這個模型服務在設定裡已經不存在了，請到「設定 → 模型」裡看看", "This model provider no longer exists. Check \"Settings → Models\"."],
  ["model_not_found", "这个模型不可用，请换一个", "這個模型無法使用，請換一個", "This model is unavailable. Pick another one."],
  ["model_delisted", "这个模型已下架，请换一个模型", "這個模型已下架，請換一個模型", "This model has been retired. Pick another one."],
  ["no_api_key", "还没有填写这个模型的 Key，请先到「设置 → 模型」里填写", "還沒有填寫這個模型的 Key，請先到「設定 → 模型」裡填寫", "No key has been entered for this model. Add one in \"Settings → Models\" first."],
];

const MORE: Array<[string, string, string, string]> = [
  ["session_not_found", "对话不存在或已被删除", "對話不存在或已被刪除", "Conversation not found or deleted"],
  ["chat_audit_not_found", "对话不存在或已被删除", "對話不存在或已被刪除", "Conversation not found or deleted"],
  ["feedback_session_not_found", "会话不存在", "對話不存在", "Conversation not found"],
  ["prompt_rejected", "消息没有发出去，请稍后再试", "訊息沒有送出，請稍後再試", "The message was not sent. Please try again later."],
  ["agent_busy", "助手还在处理上一条消息，请稍等", "助手還在處理上一則訊息，請稍候", "The assistant is still handling your previous message. Please wait."],
  ["command_not_allowed", "不支持这个操作", "不支援這個操作", "This action is not supported"],
  ["report_not_found", "报告不存在或已被删除", "報告不存在或已被刪除", "Report not found or deleted"],
  ["report_too_large", "报告太大，无法在页面里打开", "報告太大，無法在頁面裡開啟", "The report is too large to open here"],
  ["file_not_found", "文件不存在或已被删除", "檔案不存在或已被刪除", "File not found or deleted"],
  ["file_too_large", "文件太大，无法在页面里打开", "檔案太大，無法在頁面裡開啟", "The file is too large to open here"],
  ["path_not_allowed", "不能打开这个位置的文件", "不能開啟這個位置的檔案", "Files at this location cannot be opened"],
  ["not_a_directory", "这不是一个文件夹", "這不是一個資料夾", "This is not a folder"],
  ["too_many_watchers", "打开的文件太多，请先关掉几个标签页", "開啟的檔案太多，請先關掉幾個分頁", "Too many files are open. Close a few tabs first."],
  ["file_type_not_allowed", "附件只支持 md、txt、pdf、docx 四种格式", "附件只支援 md、txt、pdf、docx 四種格式", "Attachments must be md, txt, pdf or docx"],
  ["too_many_files", "一次最多上传 10 个附件，每个不超过 20MB", "一次最多上傳 10 個附件，每個不超過 20MB", "Upload up to 10 attachments at a time, each no larger than 20MB"],
  ["attachment_unreadable", "附件读不出文字（可能是扫描件、加密或损坏的文件）", "附件讀不出文字（可能是掃描件、加密或損壞的檔案）", "Could not read text from the attachment (it may be a scan, encrypted or damaged)"],
  ["chat_audit_body_expired", "正文已超过 180 天保留期，仅保留元数据", "正文已超過 180 天保留期，僅保留中繼資料", "The content is past the 180-day retention period; only metadata is kept"],
  ["custom_provider_not_found", "这个模型服务不存在或已被删除", "這個模型服務不存在或已被刪除", "This model provider does not exist or was deleted"],
  ["custom_provider_invalid", "填写的内容不正确，请按提示修改", "填寫的內容不正確，請依提示修改", "Some fields are invalid. Please fix them as indicated."],
  ["custom_provider_limit", "自己的模型服务有数量上限，请先删掉一个", "自己的模型服務有數量上限，請先刪掉一個", "You have reached the limit of custom providers. Delete one first."],
  ["custom_models_limit", "一个服务里的模型太多了，请删掉几个", "一個服務裡的模型太多了，請刪掉幾個", "Too many models in one provider. Remove a few."],
  ["unsafe_provider_url", "这个地址不能访问", "這個網址無法存取", "This address cannot be accessed"],
  ["provider_test_failed", "调用失败，请检查 Key 和地址", "呼叫失敗，請檢查 Key 和網址", "The call failed. Check the key and address."],
  ["skill_invalid_name", "技能名只能由小写字母、数字和连字符（-）组成，并以字母或数字开头，最多 64 位", "技能名稱只能由小寫字母、數字和連字號（-）組成，並以字母或數字開頭，最多 64 位", "Skill names may only contain lowercase letters, digits and hyphens (-), must start with a letter or digit, and can be up to 64 characters"],
  ["skill_invalid_description", "请填写一句话说明，最多 400 字，不能换行", "請填寫一句話說明，最多 400 字，不能換行", "Enter a one-line description, up to 400 characters, no line breaks"],
  ["skill_invalid_content", "请填写技能内容，内容里不能有换行和制表符以外的控制字符", "請填寫技能內容，內容裡不能有換行和定位字元以外的控制字元", "Enter the skill content. It cannot contain control characters other than line breaks and tabs."],
  ["skill_too_large", "技能内容超过 50KB 上限，请精简后再保存", "技能內容超過 50KB 上限，請精簡後再儲存", "The skill content exceeds the 50KB limit. Shorten it before saving."],
  ["too_many_skills", "技能最多 30 个，请先删除不用的", "技能最多 30 個，請先刪除不用的", "You can have up to 30 skills. Delete unused ones first."],
  ["skill_exists", "同名技能已存在，请直接编辑", "同名技能已存在，請直接編輯", "A skill with this name already exists. Edit it directly."],
  ["skill_not_found", "技能不存在或已被删除", "技能不存在或已被刪除", "Skill not found or deleted"],
  ["feedback_empty", "请先填写反馈内容", "請先填寫回饋內容", "Enter your feedback first"],
  ["feedback_too_long", "反馈内容太长了，请精简一下", "回饋內容太長了，請精簡一下", "The feedback is too long. Please shorten it."],
  ["feedback_not_found", "反馈不存在或已被删除", "回饋不存在或已被刪除", "Feedback not found or deleted"],
  ["feedback_reply_empty", "请先填写回复内容", "請先填寫回覆內容", "Enter your reply first"],
  ["feedback_reply_too_long", "回复太长了，请精简一下", "回覆太長了，請精簡一下", "The reply is too long. Please shorten it."],
  ["feedback_messages_full", "这条反馈的对话已经很长了，无法继续回复", "這則回饋的對話已經很長了，無法繼續回覆", "This feedback thread is too long to continue"],
  ["legal_service_unavailable", "检索服务暂时连不上，请先确认 erf-server 已启动（端口 30190）", "檢索服務暫時連不上，請先確認 erf-server 已啟動（連接埠 30190）", "The retrieval service is unavailable. Start erf-server on port 30190 and try again"],
  ["legal_query_not_found", "找不到这个案情，请重新选择", "找不到這個案情，請重新選擇", "That query case was not found. Pick another"],
  ["legal_case_not_found", "找不到这个案例", "找不到這個案例", "That case was not found"],
  ["legal_bad_request", "检索条件不正确，请检查后再试", "檢索條件不正確，請檢查後再試", "The search request is not valid. Check it and try again"],
  ["legal_verification_failed", "对比没有通过核验，请按提示修改后重新提交", "對比沒有通過核驗，請按提示修改後重新提交", "The comparison did not pass verification. Revise it as indicated and submit again"],
];

export const MESSAGES: PartMessages = { "zh-CN": {}, "zh-TW": {}, en: {} };
for (const [code, zhCN, zhTW, en] of [...ROWS, ...MORE]) {
  MESSAGES["zh-CN"][`err.${code}`] = zhCN;
  MESSAGES["zh-TW"][`err.${code}`] = zhTW;
  MESSAGES.en[`err.${code}`] = en;
}
Object.assign(MESSAGES["zh-CN"], { "err.waitMinutes": "约 {n} 分钟", "err.waitSeconds": "{n} 秒" });
Object.assign(MESSAGES["zh-TW"], { "err.waitMinutes": "約 {n} 分鐘", "err.waitSeconds": "{n} 秒" });
Object.assign(MESSAGES.en, { "err.waitMinutes": "about {n} min", "err.waitSeconds": "{n} sec" });
