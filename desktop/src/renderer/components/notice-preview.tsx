/**
 * Read-only native Preview Modal body for Server notices:
 * shows the full notice text with clickable links and Axe refs,
 * plus a link to its bot's chat when a bot is named; no message box.
 */
import { useCallback, useEffect, useMemo } from "react";
import { fullDate, Markdown } from "@axe-os/ui";
import { describeServerNoticeView, type NoticeInput, type PaneBadge } from "@axe-os/client-core";
import { useCanvasMarkdown } from "../canvas/canvas-markdown";
import { CANVAS_MARKDOWN_ALLOW, canvasMarkdownUrlTransform } from "../canvas/markdown-media";
import { useLinkDispatch } from "../canvas/link-context";
import { usePageFind } from "../find/find";
import { linkOptions } from "../link-router";
import styles from "../canvas/presets/item-preview.module.css";

export function NoticePreview({
  notices,
  fallbackTitle,
  onTitleChange,
}: {
  notices: readonly NoticeInput[];
  fallbackTitle?: string;
  onTitleChange: (title: string, badge?: PaneBadge) => void;
}) {
  usePageFind();
  const links = useLinkDispatch();
  const { mdComponents } = useCanvasMarkdown();

  const model = useMemo(
    () => describeServerNoticeView({ notices, fallbackTitle }),
    [notices, fallbackTitle],
  );

  useEffect(() => {
    onTitleChange(fallbackTitle || "Server notice", model.badge);
  }, [onTitleChange, fallbackTitle, model.badge]);

  const openBotChat = useCallback(
    (bot: string, e: React.MouseEvent) => {
      void links?.openLink(`bot:${bot}`, linkOptions(e));
    },
    [links],
  );

  if (model.items.length === 0) {
    return (
      <div className={styles.root} data-testid="notice-preview">
        <p className={styles.empty} role="status">
          No server notice details available.
        </p>
      </div>
    );
  }

  return (
    <div className={styles.root} data-testid="notice-preview">
      <div className={styles.noticeList}>
        {model.items.map((item) => (
          <article key={item.id} className={styles.noticeCard} data-testid={`notice-item-${item.id}`}>
            <div className={styles.headBlock}>
              <div className={styles.titleRow}>
                <h2 className={styles.title}>{item.title}</h2>
                {item.botName && (
                  <button
                    data-command="link.open"
                    type="button"
                    className={styles.chatAction}
                    data-testid={`notice-bot-chat-${item.id}`}
                    data-link={`bot:${item.botName}`}
                    onClick={(e) => openBotChat(item.botName!, e)}
                  >
                    Open {item.botName} chat
                  </button>
                )}
              </div>
              {item.createdAt && (
                <div className={styles.noticeMeta}>
                  <time dateTime={item.createdAt}>{fullDate(item.createdAt)}</time>
                </div>
              )}
            </div>
            {item.markdownBody ? (
              <Markdown
                body={item.markdownBody}
                compact
                className={styles.noticeBody}
                skipHtml
                urlTransform={canvasMarkdownUrlTransform}
                allow={CANVAS_MARKDOWN_ALLOW}
                components={mdComponents}
              />
            ) : (
              <p className={styles.empty}>No additional details.</p>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
