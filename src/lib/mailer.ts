import nodemailer from "nodemailer";
import type { EmailAddress } from "./types";

export interface EmailMessage {
  to: EmailAddress;
  subject: string;
  text: string;
  html: string;
}

export type EmailSendResult =
  | { kind: "sent"; messageId: string }
  | { kind: "failed"; error: string };

export type EmailSender = (message: EmailMessage) => Promise<EmailSendResult>;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Creates a Gmail SMTP email sender authenticated with a Gmail App Password.
 */
export function createGmailSender(
  user: string,
  appPassword: string,
): EmailSender {
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user,
      pass: appPassword,
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });

  return async (message: EmailMessage): Promise<EmailSendResult> => {
    try {
      const info = await transporter.sendMail({
        from: user,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      return {
        kind: "sent",
        messageId: info.messageId ?? "",
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        kind: "failed",
        error,
      };
    }
  };
}

/**
 * Builds the customer restock alert email listing available sizes and product URL.
 */
export function buildRestockEmail(params: {
  to: EmailAddress;
  productUrl: string;
  productId: string;
  sizes: readonly string[];
  detectedAtMs: number;
}): EmailMessage {
  const sizesText = params.sizes.join(", ");
  const detectedAtIso = formatTimestamp(params.detectedAtMs);
  const subject = `Aerie Restock Alert: ${sizesText} back in stock (${params.productId})`;

  const text = [
    `Good news! Product ${params.productId} is back in stock.`,
    "",
    `Restocked sizes: ${sizesText}`,
    `Product URL: ${params.productUrl}`,
    `Detected at: ${detectedAtIso}`,
  ].join("\n");

  const html = [
    `<p>Good news! Product <strong>${escapeHtml(params.productId)}</strong> is back in stock.</p>`,
    `<p><strong>Restocked sizes:</strong> ${escapeHtml(sizesText)}</p>`,
    `<p><strong>Product URL:</strong> <a href="${escapeHtml(params.productUrl)}">${escapeHtml(params.productUrl)}</a></p>`,
    `<p><small>Detected at ${escapeHtml(detectedAtIso)}</small></p>`,
  ].join("");

  return { to: params.to, subject, text, html };
}

/**
 * Builds an admin alert when restock notification delivery partially or fully fails.
 */
export function buildNotificationFailureEmail(params: {
  to: EmailAddress;
  productUrl: string;
  productId: string;
  sizes: readonly string[];
  failedRecipients: readonly { email: EmailAddress; error: string }[];
  attempt: number;
  maxAttempts: number;
  finalAttempt: boolean;
}): EmailMessage {
  const sizesText = params.sizes.join(", ");
  const statusLabel = params.finalAttempt
    ? "final attempt exhausted"
    : "retrying on next tick";
  const subject = `[Gingerbread Bot] Restock email delivery failed (${params.productId})`;

  const failureLines = params.failedRecipients.map(
    (entry) => `- ${entry.email}: ${entry.error}`,
  );
  const failureItemsHtml = params.failedRecipients
    .map(
      (entry) =>
        `<li><code>${escapeHtml(entry.email)}</code>: ${escapeHtml(entry.error)}</li>`,
    )
    .join("");

  const text = [
    `Restock detected for ${params.productId}, but notification delivery failed (${statusLabel}).`,
    "",
    `Restocked sizes: ${sizesText}`,
    `Product URL: ${params.productUrl}`,
    `Attempt: ${params.attempt} of ${params.maxAttempts}`,
    "Failed recipients:",
    ...failureLines,
  ].join("\n");

  const html = [
    `<p>Restock detected for <strong>${escapeHtml(params.productId)}</strong>, but notification delivery failed (${escapeHtml(statusLabel)}).</p>`,
    `<p><strong>Restocked sizes:</strong> ${escapeHtml(sizesText)}</p>`,
    `<p><strong>Product URL:</strong> <a href="${escapeHtml(params.productUrl)}">${escapeHtml(params.productUrl)}</a></p>`,
    `<p><strong>Attempt:</strong> ${params.attempt} of ${params.maxAttempts}</p>`,
    `<ul>${failureItemsHtml}</ul>`,
  ].join("");

  return { to: params.to, subject, text, html };
}

/**
 * Builds an admin outage alert when AE checks fail past the configured outage window.
 */
export function buildOutageEmail(params: {
  to: EmailAddress;
  productUrl: string;
  productId: string;
  outageHours: number;
  consecutiveFailures: number;
  lastSuccessAtMs: number | null;
  lastError: string;
  detectedAtMs: number;
}): EmailMessage {
  const lastSuccessText =
    params.lastSuccessAtMs !== null
      ? formatTimestamp(params.lastSuccessAtMs)
      : "never";
  const detectedAtIso = formatTimestamp(params.detectedAtMs);
  const subject = `[Gingerbread Bot] AE check outage for ${params.productId} (${params.consecutiveFailures} failures)`;

  const text = [
    `Gingerbread Bot has not completed a successful AE check in at least ${params.outageHours} hour(s).`,
    "",
    `Product ID: ${params.productId}`,
    `Product URL: ${params.productUrl}`,
    `Consecutive failures: ${params.consecutiveFailures}`,
    `Last successful check: ${lastSuccessText}`,
    `Latest error: ${params.lastError}`,
    `Alerted at: ${detectedAtIso}`,
  ].join("\n");

  const html = [
    `<p>Gingerbread Bot has not completed a successful AE check in at least <strong>${params.outageHours}</strong> hour(s).</p>`,
    `<p><strong>Product ID:</strong> ${escapeHtml(params.productId)}</p>`,
    `<p><strong>Product URL:</strong> <a href="${escapeHtml(params.productUrl)}">${escapeHtml(params.productUrl)}</a></p>`,
    `<p><strong>Consecutive failures:</strong> ${params.consecutiveFailures}</p>`,
    `<p><strong>Last successful check:</strong> ${escapeHtml(lastSuccessText)}</p>`,
    `<p><strong>Latest error:</strong> ${escapeHtml(params.lastError)}</p>`,
    `<p><small>Alerted at ${escapeHtml(detectedAtIso)}</small></p>`,
  ].join("");

  return { to: params.to, subject, text, html };
}

/**
 * Builds an admin recovery email when AE checks succeed again after an outage alert.
 */
export function buildRecoveryEmail(params: {
  to: EmailAddress;
  productUrl: string;
  productId: string;
  recoveredAtMs: number;
}): EmailMessage {
  const recoveredAtIso = formatTimestamp(params.recoveredAtMs);
  const subject = `[Gingerbread Bot] AE checks recovered (${params.productId})`;

  const text = [
    `AE checks for product ${params.productId} have recovered and resumed normal monitoring.`,
    "",
    `Product URL: ${params.productUrl}`,
    `Recovered at: ${recoveredAtIso}`,
  ].join("\n");

  const html = [
    `<p>AE checks for product <strong>${escapeHtml(params.productId)}</strong> have recovered and resumed normal monitoring.</p>`,
    `<p><strong>Product URL:</strong> <a href="${escapeHtml(params.productUrl)}">${escapeHtml(params.productUrl)}</a></p>`,
    `<p><small>Recovered at ${escapeHtml(recoveredAtIso)}</small></p>`,
  ].join("");

  return { to: params.to, subject, text, html };
}
