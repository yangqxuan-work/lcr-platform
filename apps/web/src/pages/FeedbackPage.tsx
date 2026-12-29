import { useEffect, useRef, useState } from "react";
import {
  FEEDBACK_BODY_MAX_LENGTH,
  FEEDBACK_MAX_FILES,
  FEEDBACK_MAX_FILE_BYTES,
  FEEDBACK_REPLY_MAX_LENGTH,
  type UserFeedbackDetailItem,
  type UserFeedbackItem,
} from "@lcr/shared";
import { ApiFailure } from "../api.ts";
import { feedbackApi } from "../lib/feedback-api.ts";
import { useI18n } from "../hooks/useI18n";
import { errorText } from "../messages.ts";
import { ATTACHMENT_EXTENSIONS, ATTACHMENT_ACCEPT } from "../lib/workspace.ts";
import "../styles/feedback-page.css";

// 「反馈」：设置面板里的一栏。提交遇到的问题或建议（可带附件），并列出自己提交过的反馈；
// 点开一条可以和管理员来回对话，管理员回复后这里会出现红点和未读标记。

const STATUS_KEY: Record<UserFeedbackItem["status"], string> = { new: "fb2.statusNew", handled: "fb2.statusHandled" };

function failureText(failure: unknown): string {
  if (!(failure instanceof ApiFailure)) return errorText("network_error");
  const text = errorText(failure.code, failure.retryAfter);
  return failure.detail ? `${text}（${failure.detail}）` : text;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value: number, locale: string): string {
  return new Date(value).toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function FeedbackPage() {
  const { t, locale } = useI18n();
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [mine, setMine] = useState<UserFeedbackItem[] | null>(null);
  const [mineError, setMineError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  // 对话详情：一次只展开一条。
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<UserFeedbackDetailItem | null>(null);
  const [detailError, setDetailError] = useState("");
  const [reply, setReply] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState("");

  useEffect(() => {
    let cancelled = false;
    feedbackApi.myList().then(
      (response) => {
        if (!cancelled) {
          setMine(response.items);
          setMineError("");
        }
      },
      (failure) => {
        if (!cancelled) setMineError(failureText(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const patchMine = (id: string, patch: Partial<UserFeedbackItem>) => {
    setMine((current) => current?.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) ?? null);
  };

  const openConversation = async (item: UserFeedbackItem) => {
    if (openId === item.id) {
      // 再点一下收起。
      setOpenId(null);
      setDetail(null);
      setReply("");
      setReplyError("");
      return;
    }
    setOpenId(item.id);
    setDetail(null);
    setDetailError("");
    setReply("");
    setReplyError("");
    try {
      const response = await feedbackApi.myDetail(item.id);
      setDetail(response.item);
      // 打开即已读，红点本地去掉；服务端已写 user_read_at。
      patchMine(item.id, { unread: false, messageCount: response.item.messageCount });
    } catch (failure) {
      setDetailError(failureText(failure));
    }
  };

  const sendReply = async () => {
    if (!detail) return;
    const trimmed = reply.trim();
    if (!trimmed) {
      setReplyError(t("feedback.replyEmpty"));
      return;
    }
    if ([...trimmed].length > FEEDBACK_REPLY_MAX_LENGTH) {
      setReplyError(t("feedback.replyTooLong", { max: FEEDBACK_REPLY_MAX_LENGTH }));
      return;
    }
    setReplyBusy(true);
    setReplyError("");
    try {
      const response = await feedbackApi.reply(detail.id, trimmed);
      setDetail(response.item);
      setReply("");
      patchMine(response.item.id, { status: response.item.status, messageCount: response.item.messageCount, unread: response.item.unread });
    } catch (failure) {
      setReplyError(failureText(failure));
    } finally {
      setReplyBusy(false);
    }
  };

  const addFiles = (incoming: File[]) => {
    if (incoming.length === 0) return;
    setError("");
    const extensionSet = new Set<string>(ATTACHMENT_EXTENSIONS);
    const typeList = ATTACHMENT_EXTENSIONS.map((item) => item.slice(1)).join(t("fb2.listSep"));
    let next = files;
    for (const file of incoming) {
      const dot = file.name.lastIndexOf(".");
      const ext = dot < 0 ? "" : file.name.slice(dot).toLowerCase();
      if (!extensionSet.has(ext)) {
        setError(t("fb2.badType", { name: file.name, types: typeList }));
        return;
      }
      if (file.size > FEEDBACK_MAX_FILE_BYTES) {
        setError(t("fb2.tooBig", { name: file.name, size: formatSize(FEEDBACK_MAX_FILE_BYTES) }));
        return;
      }
      if (next.some((picked) => picked.name === file.name)) continue;
      next = [...next, file];
    }
    if (next.length > FEEDBACK_MAX_FILES) {
      setError(t("fb2.tooMany", { max: FEEDBACK_MAX_FILES }));
      return;
    }
    setFiles(next);
  };

  const submit = async () => {
    const trimmed = body.trim();
    if (!trimmed) {
      setError(t("fb2.bodyEmpty"));
      return;
    }
    if ([...trimmed].length > FEEDBACK_BODY_MAX_LENGTH) {
      setError(t("fb2.bodyTooLong", { max: FEEDBACK_BODY_MAX_LENGTH }));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await feedbackApi.submit(trimmed, files);
      setBody("");
      setFiles([]);
      setSaved(true);
      const response = await feedbackApi.myList();
      setMine(response.items);
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-inner">
        <h1 className="page-title">{t("fb2.title")}</h1>
        <form
          className="feedback-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          noValidate
        >
          <textarea
            className="feedback-textarea"
            value={body}
            rows={6}
            maxLength={FEEDBACK_BODY_MAX_LENGTH}
            placeholder={t("fb2.placeholder")}
            aria-label={t("fb2.bodyLabel")}
            disabled={busy}
            onChange={(event) => {
              setBody(event.target.value);
              setSaved(false);
            }}
          />
          <div className="feedback-textarea-foot">
            <span className="feedback-counter">{[...body].length} / {FEEDBACK_BODY_MAX_LENGTH}</span>
          </div>
          <div className="feedback-files">
            <input
              ref={fileInput}
              className="visually-hidden"
              type="file"
              multiple
              accept={ATTACHMENT_ACCEPT}
              disabled={busy}
              onChange={(event) => {
                addFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <button type="button" className="btn-secondary" onClick={() => fileInput.current?.click()} disabled={busy}>
              {t("fb2.addFiles")}
            </button>
            <span className="feedback-files-hint">
              {t("fb2.supports", { types: ATTACHMENT_EXTENSIONS.map((ext) => ext.slice(1)).join(t("fb2.listSep")) })}
            </span>
          </div>
          {files.length > 0 && (
            <ul className="feedback-file-list" aria-label={t("fb2.pickedLabel")}>
              {files.map((file) => (
                <li key={`${file.name}-${file.size}`} className="feedback-file">
                  <span className="feedback-file-name" title={file.name}>
                    {file.name}
                  </span>
                  <span className="feedback-file-meta">{formatSize(file.size)}</span>
                  <button
                    type="button"
                    className="feedback-file-remove"
                    aria-label={t("fb2.removeFile", { name: file.name })}
                    disabled={busy}
                    onClick={() => setFiles(files.filter((picked) => picked !== file))}
                  >
                    {t("fb2.remove")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {error && <p className="feedback-error" role="alert">{error}</p>}
          <div className="feedback-actions">
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? t("fb2.submitting") : t("fb2.submit")}
            </button>
            {saved && <span className="feedback-saved" role="status">{t("fb2.thanks")}</span>}
          </div>
        </form>
        <h2 className="feedback-list-title">{t("fb2.mineTitle")}</h2>
        {mineError && <p className="feedback-error" role="alert">{mineError}</p>}
        {mine === null && !mineError && <p className="page-status" role="status">{t("feedback.loading")}</p>}
        {mine?.length === 0 && <p className="page-status">{t("fb2.mineEmpty")}</p>}
        {mine !== null && mine.length > 0 && (
          <ul className="feedback-mine">
            {mine.map((item) => {
              const open = openId === item.id;
              return (
                <li key={item.id} className="feedback-mine-item">
                  <button
                    type="button"
                    className="feedback-mine-toggle"
                    aria-expanded={open}
                    onClick={() => void openConversation(item)}
                  >
                    <div className="feedback-mine-head">
                      <span className="feedback-status" data-status={item.status}>{t(STATUS_KEY[item.status])}</span>
                      <span className="feedback-mine-time">{formatTime(item.createdAt, locale)}</span>
                      {item.messageCount > 0 && (
                        <span className="feedback-mine-files">{t("feedback.messagesCount", { count: item.messageCount })}</span>
                      )}
                      {item.attachmentCount > 0 && (
                        <span className="feedback-mine-files">{t("fb2.attachments", { count: item.attachmentCount })}</span>
                      )}
                      {item.unread && <span className="feedback-mine-unread" title={t("feedback.unreadTitle")} />}
                    </div>
                    <p className="feedback-mine-body" title={item.summary}>{item.summary}</p>
                  </button>
                  {open && (
                    <div className="feedback-conversation">
                      {detailError && <p className="feedback-error" role="alert">{detailError}</p>}
                      {!detail && !detailError && <p className="page-status" role="status">{t("feedback.loading")}</p>}
                      {detail && (
                        <>
                          <section className="feedback-conversation-title">{t("feedback.conversation")}</section>
                          <div className="feedback-message feedback-message-me">
                            <div className="feedback-message-meta">
                              <strong>{t("feedback.meName")}</strong>
                              <time>{formatTime(detail.createdAt, locale)}</time>
                            </div>
                            <p className="feedback-message-body">{detail.body}</p>
                          </div>
                          {detail.messages.map((message) => (
                            <div key={message.id} className={`feedback-message ${message.authorKind === "admin" ? "feedback-message-admin" : "feedback-message-me"}`}>
                              <div className="feedback-message-meta">
                                <strong>{message.authorKind === "admin" ? t("feedback.adminName") : t("feedback.meName")}</strong>
                                <time>{formatTime(message.createdAt, locale)}</time>
                              </div>
                              <p className="feedback-message-body">{message.body}</p>
                            </div>
                          ))}
                          <form
                            className="feedback-reply"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void sendReply();
                            }}
                            noValidate
                          >
                            <textarea
                              className="feedback-reply-textarea"
                              value={reply}
                              rows={3}
                              maxLength={FEEDBACK_REPLY_MAX_LENGTH}
                              placeholder={t("feedback.replyPlaceholder")}
                              aria-label={t("feedback.replyPlaceholder")}
                              disabled={replyBusy}
                              onChange={(event) => {
                                setReply(event.target.value);
                                setReplyError("");
                              }}
                            />
                            <div className="feedback-reply-foot">
                              <span className="feedback-counter">{[...reply].length} / {FEEDBACK_REPLY_MAX_LENGTH}</span>
                              <button type="submit" className="btn-primary" disabled={replyBusy || !reply.trim()}>
                                {replyBusy ? t("feedback.replySending") : t("feedback.replySend")}
                              </button>
                            </div>
                            {replyError && <p className="feedback-error" role="alert">{replyError}</p>}
                          </form>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}