/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import type * as accessLinks from "../accessLinks.js";
import type * as admins from "../admins.js";
import type * as approvals from "../approvals.js";
import type * as auth from "../auth.js";
import type * as b2b from "../b2b.js";
import type * as brand from "../brand.js";
import type * as brandActions from "../brandActions.js";
import type * as clientPurge from "../clientPurge.js";
import type * as clients from "../clients.js";
import type * as crmExport from "../crmExport.js";
import type * as crmImport from "../crmImport.js";
import type * as crmSync from "../crmSync.js";
import type * as crons from "../crons.js";
import type * as dashboard from "../dashboard.js";
import type * as deadlines from "../deadlines.js";
import type * as docStudio from "../docStudio.js";
import type * as docStudioActions from "../docStudioActions.js";
import type * as documentScan from "../documentScan.js";
import type * as documents from "../documents.js";
import type * as health from "../health.js";
import type * as http from "../http.js";
import type * as invoices from "../invoices.js";
import type * as lib_adminEmails from "../lib/adminEmails.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_autofill from "../lib/autofill.js";
import type * as lib_brandSeal from "../lib/brandSeal.js";
import type * as lib_consent from "../lib/consent.js";
import type * as lib_cors from "../lib/cors.js";
import type * as lib_crypto from "../lib/crypto.js";
import type * as lib_docFields from "../lib/docFields.js";
import type * as lib_docPdf from "../lib/docPdf.js";
import type * as lib_docx from "../lib/docx.js";
import type * as lib_docxBrand from "../lib/docxBrand.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_files from "../lib/files.js";
import type * as lib_hashReputation from "../lib/hashReputation.js";
import type * as lib_invoiceFlow from "../lib/invoiceFlow.js";
import type * as lib_ipAllowlist from "../lib/ipAllowlist.js";
import type * as lib_links from "../lib/links.js";
import type * as lib_logoPng from "../lib/logoPng.js";
import type * as lib_mailFrame from "../lib/mailFrame.js";
import type * as lib_metrics from "../lib/metrics.js";
import type * as lib_money from "../lib/money.js";
import type * as lib_notify from "../lib/notify.js";
import type * as lib_notifyKinds from "../lib/notifyKinds.js";
import type * as lib_otpLimits from "../lib/otpLimits.js";
import type * as lib_overview from "../lib/overview.js";
import type * as lib_pdfAnnotations from "../lib/pdfAnnotations.js";
import type * as lib_pdfAutofill from "../lib/pdfAutofill.js";
import type * as lib_pdfStamp from "../lib/pdfStamp.js";
import type * as lib_related from "../lib/related.js";
import type * as lib_reminders from "../lib/reminders.js";
import type * as lib_reportData from "../lib/reportData.js";
import type * as lib_reports from "../lib/reports.js";
import type * as lib_resend from "../lib/resend.js";
import type * as lib_romeTime from "../lib/romeTime.js";
import type * as lib_sheets from "../lib/sheets.js";
import type * as lib_signature from "../lib/signature.js";
import type * as lib_siteConfig from "../lib/siteConfig.js";
import type * as lib_templates from "../lib/templates.js";
import type * as lib_text from "../lib/text.js";
import type * as lib_validators from "../lib/validators.js";
import type * as lib_webhookSignature from "../lib/webhookSignature.js";
import type * as lib_widgets from "../lib/widgets.js";
import type * as maintenance from "../maintenance.js";
import type * as notifications from "../notifications.js";
import type * as notifyActions from "../notifyActions.js";
import type * as otp from "../otp.js";
import type * as otpDelivery from "../otpDelivery.js";
import type * as pages from "../pages.js";
import type * as paymentReminders from "../paymentReminders.js";
import type * as portal from "../portal.js";
import type * as projects from "../projects.js";
import type * as reminders from "../reminders.js";
import type * as reportExport from "../reportExport.js";
import type * as reports from "../reports.js";
import type * as signActions from "../signActions.js";
import type * as signatures from "../signatures.js";
import type * as site from "../site.js";
import type * as siteMail from "../siteMail.js";
import type * as stripe from "../stripe.js";
import type * as stripeActions from "../stripeActions.js";
import type * as subscriptions from "../subscriptions.js";
import type * as telegram from "../telegram.js";
import type * as tickets from "../tickets.js";
import type * as webhooks from "../webhooks.js";

declare const fullApi: ApiFromModules<{
  accessLinks: typeof accessLinks;
  admins: typeof admins;
  approvals: typeof approvals;
  auth: typeof auth;
  b2b: typeof b2b;
  brand: typeof brand;
  brandActions: typeof brandActions;
  clientPurge: typeof clientPurge;
  clients: typeof clients;
  crmExport: typeof crmExport;
  crmImport: typeof crmImport;
  crmSync: typeof crmSync;
  crons: typeof crons;
  dashboard: typeof dashboard;
  deadlines: typeof deadlines;
  docStudio: typeof docStudio;
  docStudioActions: typeof docStudioActions;
  documentScan: typeof documentScan;
  documents: typeof documents;
  health: typeof health;
  http: typeof http;
  invoices: typeof invoices;
  "lib/adminEmails": typeof lib_adminEmails;
  "lib/audit": typeof lib_audit;
  "lib/auth": typeof lib_auth;
  "lib/autofill": typeof lib_autofill;
  "lib/brandSeal": typeof lib_brandSeal;
  "lib/consent": typeof lib_consent;
  "lib/cors": typeof lib_cors;
  "lib/crypto": typeof lib_crypto;
  "lib/docFields": typeof lib_docFields;
  "lib/docPdf": typeof lib_docPdf;
  "lib/docx": typeof lib_docx;
  "lib/docxBrand": typeof lib_docxBrand;
  "lib/errors": typeof lib_errors;
  "lib/files": typeof lib_files;
  "lib/hashReputation": typeof lib_hashReputation;
  "lib/invoiceFlow": typeof lib_invoiceFlow;
  "lib/ipAllowlist": typeof lib_ipAllowlist;
  "lib/links": typeof lib_links;
  "lib/logoPng": typeof lib_logoPng;
  "lib/mailFrame": typeof lib_mailFrame;
  "lib/metrics": typeof lib_metrics;
  "lib/money": typeof lib_money;
  "lib/notify": typeof lib_notify;
  "lib/notifyKinds": typeof lib_notifyKinds;
  "lib/otpLimits": typeof lib_otpLimits;
  "lib/overview": typeof lib_overview;
  "lib/pdfAnnotations": typeof lib_pdfAnnotations;
  "lib/pdfAutofill": typeof lib_pdfAutofill;
  "lib/pdfStamp": typeof lib_pdfStamp;
  "lib/related": typeof lib_related;
  "lib/reminders": typeof lib_reminders;
  "lib/reportData": typeof lib_reportData;
  "lib/reports": typeof lib_reports;
  "lib/resend": typeof lib_resend;
  "lib/romeTime": typeof lib_romeTime;
  "lib/sheets": typeof lib_sheets;
  "lib/signature": typeof lib_signature;
  "lib/siteConfig": typeof lib_siteConfig;
  "lib/templates": typeof lib_templates;
  "lib/text": typeof lib_text;
  "lib/validators": typeof lib_validators;
  "lib/webhookSignature": typeof lib_webhookSignature;
  "lib/widgets": typeof lib_widgets;
  maintenance: typeof maintenance;
  notifications: typeof notifications;
  notifyActions: typeof notifyActions;
  otp: typeof otp;
  otpDelivery: typeof otpDelivery;
  pages: typeof pages;
  paymentReminders: typeof paymentReminders;
  portal: typeof portal;
  projects: typeof projects;
  reminders: typeof reminders;
  reportExport: typeof reportExport;
  reports: typeof reports;
  signActions: typeof signActions;
  signatures: typeof signatures;
  site: typeof site;
  siteMail: typeof siteMail;
  stripe: typeof stripe;
  stripeActions: typeof stripeActions;
  subscriptions: typeof subscriptions;
  telegram: typeof telegram;
  tickets: typeof tickets;
  webhooks: typeof webhooks;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
