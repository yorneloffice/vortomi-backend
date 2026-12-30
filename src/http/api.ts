import type { FastifyPluginAsync } from 'fastify'
import type { Database } from '../db/client.ts'
import { AccessDirectory } from '../modules/access/access-directory.ts'
import { accessRoutes } from '../modules/access/access.routes.ts'
import { MyAccount } from '../modules/account/my-account.ts'
import { myAccountRoutes } from '../modules/account/my-account.routes.ts'
import type { AccessTokenVerifier } from '../modules/access/identity.ts'
import type { ChannelCredentials } from '../modules/channels/channel-credentials.ts'
import { ContactService } from '../modules/contacts/contact-service.ts'
import { CustomFieldService } from '../modules/custom-fields/custom-field-service.ts'
import { BusinessTypeService } from '../modules/setup/business-type-service.ts'
import { SetupService } from '../modules/setup/setup-service.ts'
import { businessTypeRoutes, setupRoutes } from '../modules/setup/setup.routes.ts'
import { customFieldRoutes } from '../modules/custom-fields/custom-fields.routes.ts'
import { contactRoutes } from '../modules/contacts/contacts.routes.ts'
import { TagService } from '../modules/contacts/tag-service.ts'
import { ConversationCommands } from '../modules/conversations/conversation-commands.ts'
import { ConversationQueries } from '../modules/conversations/conversation-queries.ts'
import { conversationRoutes } from '../modules/conversations/conversations.routes.ts'
import { chatMediaRoutes } from '../modules/chat-media/chat-media.routes.ts'
import type { MediaStores } from '../modules/chat-media/media-archiver.ts'
import { OutboundService } from '../modules/messaging/outbound.service.ts'
import { StartConversationService } from '../modules/messaging/start-conversation.service.ts'
import { CategoryService } from '../modules/inventory/category-service.ts'
import { InventoryService } from '../modules/inventory/inventory-service.ts'
import { VariantTypeService } from '../modules/inventory/variant-type-service.ts'
import { inventoryRoutes } from '../modules/inventory/inventory.routes.ts'
import { UsageService } from '../modules/usage/usage-service.ts'
import { usageRoutes } from '../modules/usage/usage.routes.ts'
import type { ModelRoster } from '../modules/agent/model-roster.ts'
import { platformRoutes } from '../modules/platform/platform.routes.ts'
import { type AuthenticatorFactors, SupabaseAuthenticatorFactors } from '../modules/platform/authenticator-factors.ts'
import { PlatformTeamService } from '../modules/platform/platform-team-service.ts'
import { type StaffAccounts, SupabaseStaffAccounts } from '../modules/platform/staff-accounts.ts'
import { platformInvitationRoutes, publicPlatformInvitationRoutes } from '../modules/platform/platform-team.routes.ts'
import { TenantAdminService } from '../modules/platform/tenant-admin-service.ts'
import { ChannelAdminService } from '../modules/platform/channel-admin-service.ts'
import { InvitationService } from '../modules/team/invitation-service.ts'
import { invitationRoutes, publicInvitationRoutes } from '../modules/team/invitation.routes.ts'
import { TeamService } from '../modules/team/team-service.ts'
import { teamRoutes } from '../modules/team/team.routes.ts'
import { CompanyPasswordResets } from '../modules/password-reset/company-password-resets.ts'
import type { PasswordResetLinks } from '../modules/password-reset/password-reset-links.ts'
import { companyPasswordResetRoutes, publicPasswordResetRoutes } from '../modules/password-reset/password-reset.routes.ts'
import { PipelineService } from '../modules/workspace/pipeline-service.ts'
import { QuickReplyService } from '../modules/workspace/quick-reply-service.ts'
import { SettingsService } from '../modules/workspace/settings-service.ts'
import { workspaceRoutes } from '../modules/workspace/workspace.routes.ts'
import { TemplateService } from '../modules/templates/template-service.ts'
import { templateRoutes } from '../modules/templates/templates.routes.ts'
import type { CatalogConnectionService } from '../modules/catalog-source/catalog-connection-service.ts'
import { companyCatalogSourceRoutes } from '../modules/catalog-source/catalog-source.routes.ts'
import type { CatalogSources } from '../modules/catalog-source/catalog-sources.ts'
import type { BcvRateService } from '../modules/exchange-rates/bcv-rate.service.ts'
import { ExchangeRateService } from '../modules/exchange-rates/exchange-rate-service.ts'
import { exchangeRateRoutes } from '../modules/exchange-rates/exchange-rates.routes.ts'
import type { InboxFeed } from '../modules/realtime/inbox-feed.ts'
import { realtimeRoutes } from '../modules/realtime/realtime.routes.ts'
import { ReportService } from '../modules/reports/report-service.ts'
import { reportsRoutes } from '../modules/reports/reports.routes.ts'
import type { MediaDownloader, TemplateRegistry, WabaDirectory, WhatsAppSender } from '../modules/whatsapp/cloud-api.client.ts'
import { type AgentAvailability, agentRoutes } from '../modules/agent/agent.routes.ts'
import { DeliveryService } from '../modules/delivery/delivery-service.ts'
import { deliveryRoutes } from '../modules/delivery/delivery.routes.ts'
import { BotDelivery } from '../modules/messaging/bot-delivery.ts'
import { DailyCloseService } from '../modules/orders/daily-close.ts'
import { OrderConfirmation } from '../modules/orders/order-confirmation.ts'
import { OrderService } from '../modules/orders/order-service.ts'
import { PaymentMethodService } from '../modules/payment-methods/payment-method-service.ts'
import { paymentMethodRoutes } from '../modules/payment-methods/payment-methods.routes.ts'
import { companyPlanRoutes } from '../modules/platform/company-plans.routes.ts'
import { SubscriptionCounts, SubscriptionService } from '../modules/subscriptions/subscription-service.ts'
import { companySubscriptionRoutes } from '../modules/subscriptions/subscription.routes.ts'
import { SubscriptionPaymentService } from '../modules/subscriptions/subscription-payment-service.ts'
import type { PaymentProofStore } from '../modules/subscriptions/payment-proof-store.ts'
import { PlatformPlanService } from '../modules/platform/platform-plans.ts'
import { PaymentRegistration } from '../modules/orders/payment-registration.ts'
import type { PurchaseReader } from '../modules/orders/purchase-reader.ts'
import { orderRoutes } from '../modules/orders/orders.routes.ts'
import { ReceiptSettingsService } from '../modules/sale-receipts/receipt-settings-service.ts'
import { SaleReceiptService } from '../modules/sale-receipts/sale-receipt-service.ts'
import { saleReceiptRoutes } from '../modules/sale-receipts/sale-receipts.routes.ts'
import { ChannelSignupService } from '../modules/channels/channel-signup-service.ts'
import { type SignupLaunch, channelSignupRoutes } from '../modules/channels/channel-signup.routes.ts'
import { ChannelRemovalService } from '../modules/channels/channel-removal.ts'
import { channelRemovalRoutes } from '../modules/channels/channel-removal.routes.ts'
import type { BusinessTokenExchange } from '../modules/whatsapp/meta-oauth.client.ts'
import { authenticate } from './authenticate.ts'
import { toApiError } from './domain-errors.ts'
import { installErrorHandler } from './errors.ts'
import type { AccountEmails } from '../modules/account/account-emails.ts'
import { MemberEmailService } from '../modules/platform/member-email-service.ts'
import { PlatformAlertService } from '../modules/platform/platform-alert-service.ts'
import { WEBHOOK_MAX_ATTEMPTS } from '../modules/inbox/webhook-processor.ts'

export interface ApiOptions {
  db: Database
  verifier: AccessTokenVerifier
  credentials: ChannelCredentials
  sender: WhatsAppSender
  templateRegistry: TemplateRegistry
  wabaDirectory: WabaDirectory
  feed: InboxFeed
  bcv: Pick<BcvRateService, 'refresh'>
  catalogs?: Pick<CatalogSources, 'systemRate'>
  catalogConnections?: CatalogConnectionService
  /** The models the agent thinks with, for the console to choose; null: it cannot. */
  aiModels?: ModelRoster | null
  agent: AgentAvailability
  signup?: { exchange: BusinessTokenExchange; launch: SignupLaunch }
  authenticatorFactors?: AuthenticatorFactors
  staffAccounts?: StaffAccounts
  mediaStores: MediaStores
  /** «Registrar como pago»: Meta's originals, and what finds in the chat what a payment is for. */
  payments: { downloader: MediaDownloader; purchases: PurchaseReader } | null
  paymentProofs: PaymentProofStore | null
  accountEmails: AccountEmails | null
  resetLinks: PasswordResetLinks
}

const COMPANY = '/tenants/:tenantId'

/**
 * The few answers given without a session (/api/public): an invitation link shows who it is
 * for before the person has an account. Same error answers as the rest of the API.
 */
export const publicApiRoutes: FastifyPluginAsync<{ db: Database; resetLinks: PasswordResetLinks }> = async (app, { db, resetLinks }) => {
  installErrorHandler(app, toApiError)
  await app.register(publicInvitationRoutes, { invitations: new InvitationService(db) })
  await app.register(publicPlatformInvitationRoutes, { team: new PlatformTeamService(db, new SupabaseAuthenticatorFactors(db)) })
  await app.register(publicPasswordResetRoutes, { links: resetLinks })
}

/**
 * The panel's API (/api). Everything in here requires a verified Supabase session;
 * company data is only reached through inCompany() (membership + withTenant).
 */
export const apiRoutes: FastifyPluginAsync<ApiOptions> = async (app, { db, verifier, credentials, sender, templateRegistry, wabaDirectory, feed, bcv, catalogs, catalogConnections, aiModels, agent, signup, authenticatorFactors, staffAccounts, mediaStores, payments, paymentProofs, accountEmails, resetLinks }) => {
  installErrorHandler(app, toApiError)
  app.decorateRequest('identity', null)
  app.addHook('onRequest', authenticate(verifier))

  const directory = new AccessDirectory(db)
  const conversationQueries = new ConversationQueries()

  await app.register(accessRoutes, { db, directory })
  // «Mi perfil» (mockup web-29): one's own account, devices and activity.
  await app.register(myAccountRoutes, { directory, account: new MyAccount(db, staffAccounts ?? new SupabaseStaffAccounts(db)) })
  const usage = new UsageService()
  const invitations = new InvitationService(db)
  const tenantAdmin = new TenantAdminService(db, invitations, credentials, wabaDirectory)
  const businessTypes = new BusinessTypeService(db)
  await app.register(businessTypeRoutes, { types: businessTypes })
  const channelAdmin = new ChannelAdminService(db, credentials, wabaDirectory, tenantAdmin)
  const channelRemoval = new ChannelRemovalService(db, credentials, wabaDirectory, mediaStores, app.log)
  const accounts = staffAccounts ?? new SupabaseStaffAccounts(db)
  const platformTeam = new PlatformTeamService(db, authenticatorFactors ?? new SupabaseAuthenticatorFactors(db), accounts, resetLinks)
  const companyResets = new CompanyPasswordResets(db, resetLinks, accounts)
  const memberEmails = new MemberEmailService(db, accountEmails, accounts)
  await app.register(platformRoutes, { prefix: '/platform', directory, tenants: tenantAdmin, db, usage, types: businessTypes, channels: channelAdmin, removal: channelRemoval, team: platformTeam, resets: companyResets, emails: memberEmails, alerts: new PlatformAlertService(db, usage, { agentCap: agent.monthlyCap, webhookMaxAttempts: WEBHOOK_MAX_ATTEMPTS }), agentCap: agent.monthlyCap, bcv, paymentProofs, aiModels: aiModels ?? null, ...(catalogConnections ? { catalogConnections } : {}) })
  await app.register(platformInvitationRoutes, { team: platformTeam })
  await app.register(usageRoutes, { prefix: COMPANY, db, usage })
  const outbound = new OutboundService(db, conversationQueries, credentials, sender)
  await app.register(conversationRoutes, {
    prefix: `${COMPANY}/conversations`,
    db,
    queries: conversationQueries,
    commands: new ConversationCommands(conversationQueries),
    outbound,
    starter: new StartConversationService(db, conversationQueries, outbound),
  })
  await app.register(chatMediaRoutes, { prefix: `${COMPANY}/conversations`, db, queries: conversationQueries, stores: mediaStores })
  const customFields = new CustomFieldService()
  await app.register(customFieldRoutes, { prefix: COMPANY, db, fields: customFields })
  await app.register(setupRoutes, { prefix: COMPANY, db, setup: new SetupService(customFields) })
  const contactService = new ContactService(customFields)
  await app.register(contactRoutes, { prefix: COMPANY, db, contacts: contactService, tags: new TagService() })
  await app.register(templateRoutes, { prefix: COMPANY, db, templates: new TemplateService(db, credentials, templateRegistry) })
  const categories = new CategoryService()
  const variantTypes = new VariantTypeService()
  await app.register(inventoryRoutes, { prefix: COMPANY, db, inventory: new InventoryService(categories, variantTypes, customFields), categories, variantTypes })
  await app.register(realtimeRoutes, { prefix: COMPANY, db, feed })
  await app.register(reportsRoutes, { prefix: COMPANY, db, reports: new ReportService() })
  await app.register(exchangeRateRoutes, { prefix: COMPANY, db, rates: new ExchangeRateService(), bcv, ...(catalogs ? { catalogs } : {}) })
  // The company's own API as the agent's catalog (Ajustes → Inventario).
  if (catalogConnections) await app.register(companyCatalogSourceRoutes, { db, connections: catalogConnections })
  await app.register(teamRoutes, { prefix: COMPANY, db, team: new TeamService(), invitations })
  await app.register(companyPasswordResetRoutes, { prefix: COMPANY, db, resets: companyResets })
  await app.register(channelSignupRoutes, {
    prefix: COMPANY,
    db,
    signup: new ChannelSignupService(db, credentials, wabaDirectory, tenantAdmin, signup?.exchange ?? null, app.log),
    launch: signup?.launch ?? null,
  })
  await app.register(channelRemovalRoutes, { prefix: COMPANY, db, removal: channelRemoval })
  await app.register(invitationRoutes, { invitations })
  await app.register(agentRoutes, { prefix: COMPANY, db, agent })
  await app.register(deliveryRoutes, { prefix: COMPANY, db, delivery: new DeliveryService() })
  await app.register(paymentMethodRoutes, { prefix: COMPANY, db, methods: new PaymentMethodService() })
  // Vortomi's active plans, for the company's Suscripción → Planes (its admins only).
  await app.register(companyPlanRoutes, { prefix: COMPANY, db, plans: new PlatformPlanService(db, new SubscriptionCounts(db)) })
  // The company's own subscription: open even when it owes (mockup web-37).
  await app.register(companySubscriptionRoutes, {
    prefix: COMPANY,
    db,
    subscriptions: new SubscriptionService(db),
    payments: new SubscriptionPaymentService(db, paymentProofs),
  })
  const orders = new OrderService()
  const botDelivery = new BotDelivery(db, credentials, sender)
  const confirmation = new OrderConfirmation(orders, botDelivery)
  const receiptSettings = new ReceiptSettingsService()
  const saleReceipts = new SaleReceiptService(orders, receiptSettings, botDelivery)
  await app.register(orderRoutes, { prefix: COMPANY, db, orders, confirmation, saleReceipts, dailyClose: new DailyCloseService(orders), registration: new PaymentRegistration(db, conversationQueries, credentials, payments?.downloader ?? null, mediaStores, payments?.purchases ?? null, app.log) })
  await app.register(saleReceiptRoutes, { prefix: COMPANY, db, settings: receiptSettings, receipts: saleReceipts })
  await app.register(workspaceRoutes, {
    prefix: COMPANY,
    db,
    settings: new SettingsService(),
    quickReplies: new QuickReplyService(),
    pipeline: new PipelineService(contactService),
  })
}
