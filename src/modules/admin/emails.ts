import { env } from "../../config/env.ts";
import { APP_NAME, buildEmail } from "../../lib/mailer.ts";

const itemUrl = (slug: string) => `${env.email.webAppUrl}/items/${encodeURIComponent(slug)}`;

export const itemApprovedMessage = (to: string, title: string, slug: string) =>
  buildEmail(
    to,
    `Your listing "${title}" is now live on ${APP_NAME}`,
    [`Good news — your listing "${title}" passed review and is now live for renters to discover.`],
    { label: "View listing", url: itemUrl(slug) },
    `Manage or pause your listing anytime from your ${APP_NAME} account.`,
  );

export const itemRejectedMessage = (to: string, title: string, reason: string) =>
  buildEmail(
    to,
    `Update needed for your listing "${title}" on ${APP_NAME}`,
    [
      `Your listing "${title}" wasn't approved yet.`,
      `Reason: ${reason}`,
      "Update your listing details or photos and it will be reviewed again.",
    ],
    { label: "Review your listings", url: `${env.email.webAppUrl}/account` },
    `If you have questions about our listing guidelines, reply or contact ${APP_NAME} support.`,
  );
