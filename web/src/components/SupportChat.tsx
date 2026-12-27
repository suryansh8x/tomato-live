import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, askSupport, serverNow } from "../api";
import type { ChatMessage, SupportAnswer } from "../types";
import { cx, formatClockSeconds } from "../utils";
import { Icon } from "./Icon";

const TOOL_LABELS: Record<string, string> = {
  get_order_status: "Order status",
  get_rider_location: "Rider location",
  get_offer_history: "Offer history",
  count_online_riders_near_restaurant: "Nearby riders",
  classify_delay: "Delay classifier",
};

const INTENT_LABELS: Record<string, string> = {
  where_is_my_order: "Where is my order",
  why_is_it_late: "Why is it late",
  status_summary: "Status summary",
};

export interface SupportChatProps {
  city: string;
  token: string | null;
  orderId?: string;
  chips?: string[];
  className?: string;
  greeting?: string;
  compact?: boolean;
}

let messageSeq = 1;

export function SupportChat({ city, token, orderId, chips, className, greeting, compact }: SupportChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const intro =
    greeting ??
    (orderId
      ? "Ask me anything about this order — every answer is grounded in its live status, rider pings and delay signals."
      : "Ask me where your order is, why it might be late, or for a quick status summary.");
  const suggested = chips ?? ["Where is my order?", "Why is it late?", "Give me a status summary"];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending]);

  async function send(text: string): Promise<void> {
    const question = text.trim();
    if (!question || pending) return;
    const userMessage: ChatMessage = { id: messageSeq++, role: "user", text: question, createdAt: serverNow() };
    setMessages((prev) => [...prev, userMessage]);
    setInput("");
    setPending(true);
    // Small pause keeps the typing indicator legible for very fast local responses.
    await new Promise((resolve) => setTimeout(resolve, 260));
    try {
      const answer = await askSupport(city, token, question, orderId);
      setMessages((prev) => [
        ...prev,
        { id: messageSeq++, role: "assistant", text: answer.answer, createdAt: serverNow(), answer },
      ]);
    } catch (err) {
      const apiErr = err instanceof ApiError ? err : null;
      const message = apiErr
        ? `${apiErr.message}${apiErr.retryAfter ? ` Try again in ${apiErr.retryAfter}s.` : ""}`
        : "I couldn't reach the support service. Please try again.";
      setMessages((prev) => [
        ...prev,
        { id: messageSeq++, role: "assistant", text: message, createdAt: serverNow(), error: true },
      ]);
    } finally {
      setPending(false);
    }
  }

  const hasUserMessage = messages.some((m) => m.role === "user");

  return (
    <div class={cx("chat", compact && "chat-compact", className)}>
      <div class="chat-scroll" ref={scrollRef}>
        <div class="chat-msg chat-msg-assistant chat-intro">
          <span class="chat-avatar">
            <Icon name="sparkles" size={15} />
          </span>
          <div class="chat-bubble">
            <p>{intro}</p>
          </div>
        </div>

        {messages.map((message) => (
          <ChatBubble key={message.id} message={message} />
        ))}

        {pending && (
          <div class="chat-msg chat-msg-assistant">
            <span class="chat-avatar">
              <Icon name="sparkles" size={15} />
            </span>
            <div class="chat-bubble chat-typing" aria-label="Tomato AI is thinking">
              <i />
              <i />
              <i />
            </div>
          </div>
        )}
      </div>

      {!hasUserMessage && (
        <div class="chat-chips">
          {suggested.map((chip) => (
            <button key={chip} type="button" class="chip" disabled={pending} onClick={() => void send(chip)}>
              {chip}
            </button>
          ))}
        </div>
      )}

      <form
        class="chat-form"
        onSubmit={(event) => {
          event.preventDefault();
          void send(input);
        }}
      >
        <input
          ref={inputRef}
          class="chat-input"
          type="text"
          value={input}
          maxLength={1000}
          placeholder={orderId ? "Ask about this order…" : "Type your question…"}
          aria-label="Ask Tomato AI a question"
          onInput={(event) => setInput((event.currentTarget as HTMLInputElement).value)}
        />
        <button type="submit" class="chat-send" disabled={pending || !input.trim()} aria-label="Send question">
          <Icon name={pending ? "loader" : "send"} size={16} className={pending ? "spin" : undefined} />
        </button>
      </form>
      <p class="chat-foot">
        <Icon name="shield" size={12} />
        Grounded in live order, rider and delay data
      </p>
    </div>
  );
}

function ChatBubble({ message }: { message: ChatMessage }) {
  if (message.role === "user") {
    return (
      <div class="chat-msg chat-msg-user">
        <div class="chat-bubble">
          <p>{message.text}</p>
        </div>
      </div>
    );
  }

  const answer: SupportAnswer | undefined = message.answer;
  const intent = answer?.intent ? INTENT_LABELS[answer.intent] ?? answer.intent : null;
  const calls = answer?.tool_calls ?? [];

  return (
    <div class={cx("chat-msg chat-msg-assistant", message.error && "is-error")}>
      <span class="chat-avatar">
        <Icon name={message.error ? "alert-circle" : "sparkles"} size={15} />
      </span>
      <div class="chat-bubble">
        <p>{message.text}</p>
        {answer && (
          <div class="chat-meta">
            <span class="chat-grounded" title="Answer generated only from live backend data">
              <Icon name="shield" size={12} />
              Grounded
            </span>
            {intent && <span class="chat-meta-pill">{intent}</span>}
            {answer.delayed && answer.delay_label && (
              <span class="chat-meta-pill chat-meta-warn">{answer.delay_label}</span>
            )}
          </div>
        )}
        {calls.length > 0 && (
          <details class="chat-tools">
            <summary>
              <Icon name="route" size={12} />
              {calls.length} live lookup{calls.length === 1 ? "" : "s"}
              <Icon name="chevron-down" size={12} className="chat-tools-caret" />
            </summary>
            <ul>
              {calls.map((call, index) => (
                <li key={index}>
                  <code>{call.tool}</code>
                  <span>{TOOL_LABELS[call.tool] ?? "Lookup"}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
        <time class="chat-time">{formatClockSeconds(message.createdAt)}</time>
      </div>
    </div>
  );
}
