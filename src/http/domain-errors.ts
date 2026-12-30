import { AgentDocumentLimitError, AgentDocumentNotFoundError } from '../modules/agent/agent-document-service.ts'
import { AgentUnavailableError } from '../modules/agent/agent.routes.ts'
import { AiModelKeyMissingError, AiModelListError } from '../modules/agent/model-roster.ts'
import { CompanyUnavailableError, CompanyUnpaidError, NotAMemberError } from '../modules/access/member-scope.ts'
import { CatalogConnectionError } from '../modules/catalog-source/catalog-connection-service.ts'
import { CatalogSourceError } from '../modules/catalog-source/catalog-read.ts'
import { CompanyNotFoundError, PlanUnavailableError, SubscriptionExistsError } from '../modules/subscriptions/subscription-service.ts'
import { PaymentRuleError } from '../modules/subscriptions/subscription-payment-service.ts'
import { ExemptionRuleError } from '../modules/subscriptions/subscription-exemptions.ts'
import { PaymentFormError } from '../modules/subscriptions/subscription-payment-forms.ts'
import { CategoryNotFoundError } from '../modules/inventory/category-service.ts'
import {
  FractionalStockError,
  InvalidQuantityError,
  InvalidVariantError,
  InventoryNotFoundError,
  MovementNotAllowedError,
  VariantTypesLockedError,
} from '../modules/inventory/inventory-service.ts'
import { VariantOptionNotFoundError, VariantTypeNotFoundError } from '../modules/inventory/variant-type-service.ts'
import { ContactNotFoundError, OwnerNotMemberError, UnknownTagError } from '../modules/contacts/contact-service.ts'
import { TagNotFoundError } from '../modules/contacts/tag-service.ts'
import { CustomFieldNotFoundError, FieldLimitError, InvalidCustomFieldError } from '../modules/custom-fields/custom-field-service.ts'
import { InvalidCustomValueError } from '../modules/custom-fields/custom-values.ts'
import { UnknownBusinessTypeError } from '../modules/setup/setup-service.ts'
import { NotADraftError, NotDiscardableError, TenantNotFoundError, WabaTakenError } from '../modules/platform/tenant-admin-service.ts'
import { TokenRequiredError } from '../modules/platform/channel-admin-service.ts'
import { MetaRefusedError, NumberNotInAccountError, NumberTakenError } from '../modules/platform/channel-errors.ts'
import { AlreadyPlatformAdminError, NotOnYourselfError, PlatformAdminNotFoundError, StaffSessionNotFoundError } from '../modules/platform/platform-team-service.ts'
import { ChannelNotFoundError, ChannelRemovedError } from '../modules/team/channel-list.ts'
import { ChannelRemovalError } from '../modules/channels/channel-removal.ts'
import { MemberEmailError } from '../modules/platform/member-email-service.ts'
import { SignupExchangeError } from '../modules/channels/signup-exchange.ts'
import { SignupGrantMismatchError, SignupNumberUnclearError, SignupUnavailableError } from '../modules/channels/channel-signup-service.ts'
import {
  AlreadyMemberError,
  InvitationEmailMismatchError,
  InvitationExpiredError,
  InvitationNotFoundError,
  UnknownChannelError,
} from '../modules/team/invitation-service.ts'
import { LastAdminError, MemberNotFoundError, OwnerProtectedError, SelfDisableError } from '../modules/team/team-service.ts'
import { WeakPasswordError } from '../modules/password-reset/account-passwords.ts'
import { ResetExpiredError, ResetNotFoundError, ResetUnavailableError } from '../modules/password-reset/password-reset-links.ts'
import {
  MemberElsewhereError,
  OwnResetError,
  OwnerNotAdminError,
  OwnerRequiredError,
  StaffMemberError,
} from '../modules/password-reset/company-password-resets.ts'
import { AssigneeCannotAttendError, ConversationNotFoundError, MentionNotMemberError } from '../modules/conversations/conversation-commands.ts'
import { MediaNotFoundError } from '../modules/chat-media/chat-media.routes.ts'
import { SessionUnknownError } from '../modules/account/my-account.ts'
import { OrderNotEditableError, OrderQuantityError, OrderWithoutLinesError } from '../modules/orders/order-lines.ts'
import { OrderNotFoundError } from '../modules/orders/order-service.ts'
import { NotAPaymentFileError } from '../modules/orders/payment-registration.ts'
import { PaymentReferenceRequiredError, PaymentReferenceUsedError } from '../modules/orders/payment-proof.ts'
import { InvalidPictureError } from '../modules/sale-receipts/picture.ts'
import { ReceiptAlreadyIssuedError, SaleReceiptNotFoundError } from '../modules/sale-receipts/sale-receipt-service.ts'
import { PaymentMethodNotFoundError, PaymentMethodOrderError } from '../modules/payment-methods/payment-method-service.ts'
import { PlanInUseError, PlanNotFoundError } from '../modules/platform/platform-plans.ts'
import { ConcurrentSendError, ServiceWindowClosedError, TemplateNotUsableError } from '../modules/messaging/outbound.service.ts'
import { InvalidPhoneError } from '../modules/messaging/phone-number.ts'
import { ConversationTakenError } from '../modules/messaging/start-conversation.service.ts'
import { InvalidTemplateError } from '../modules/templates/template-body.ts'
import { TemplateAdminRequiredError } from '../modules/templates/template-service.ts'
import { StageNotFoundError } from '../modules/workspace/pipeline-service.ts'
import { QuickReplyNotFoundError } from '../modules/workspace/quick-reply-service.ts'
import { ApiError } from './errors.ts'

type ErrorClass = new (...args: never[]) => Error

/**
 * Domain errors -> API answers, in one place. Modules throw meaningful errors and
 * know nothing about HTTP; "not found" and "not visible to you" share one answer.
 */
const DOMAIN_ERRORS: [ErrorClass, ApiError['statusCode'], string][] = [
  [NotAMemberError, 403, 'not_a_member'],
  [CompanyUnavailableError, 403, 'company_unavailable'],
  [CompanyUnpaidError, 403, 'company_unpaid'],
  [CompanyNotFoundError, 404, 'tenant_not_found'],
  [SubscriptionExistsError, 409, 'subscription_exists'],
  [PlanUnavailableError, 422, 'plan_unavailable'],
  [TemplateAdminRequiredError, 403, 'admin_required'],
  [MovementNotAllowedError, 403, 'admin_required'],
  [InventoryNotFoundError, 404, 'inventory_item_not_found'],
  [CategoryNotFoundError, 404, 'category_not_found'],
  [VariantTypeNotFoundError, 404, 'variant_type_not_found'],
  [VariantOptionNotFoundError, 404, 'variant_option_not_found'],
  [InvalidVariantError, 422, 'invalid_variant'],
  [VariantTypesLockedError, 409, 'variant_type_locked'],
  [InvalidQuantityError, 422, 'invalid_quantity'],
  [FractionalStockError, 409, 'fractional_stock'],
  [MemberNotFoundError, 404, 'member_not_found'],
  [TenantNotFoundError, 404, 'tenant_not_found'],
  [WabaTakenError, 409, 'waba_taken'],
  [NotDiscardableError, 409, 'not_discardable'],
  [NotADraftError, 409, 'not_a_draft'],
  [AlreadyPlatformAdminError, 409, 'already_platform_admin'],
  [PlatformAdminNotFoundError, 404, 'platform_admin_not_found'],
  [NotOnYourselfError, 422, 'not_on_yourself'],
  [NumberTakenError, 409, 'phone_number_taken'],
  [NumberNotInAccountError, 422, 'number_not_in_account'],
  [TokenRequiredError, 422, 'token_required'],
  [ChannelNotFoundError, 404, 'channel_not_found'],
  [ChannelRemovedError, 409, 'channel_removed'],
  [SignupUnavailableError, 409, 'signup_unavailable'],
  [SignupGrantMismatchError, 422, 'signup_grant_mismatch'],
  [SignupNumberUnclearError, 422, 'signup_number_unclear'],
  [InvitationNotFoundError, 404, 'invitation_not_found'],
  [InvitationExpiredError, 410, 'invitation_expired'],
  [InvitationEmailMismatchError, 403, 'invitation_email_mismatch'],
  [AlreadyMemberError, 409, 'already_member'],
  [UnknownChannelError, 422, 'unknown_channel'],
  [LastAdminError, 409, 'last_admin'],
  [SelfDisableError, 409, 'cannot_disable_self'],
  [OwnerProtectedError, 409, 'owner_protected'],
  [ResetNotFoundError, 404, 'reset_not_found'],
  [ResetExpiredError, 410, 'reset_expired'],
  [ResetUnavailableError, 409, 'reset_unavailable'],
  [WeakPasswordError, 422, 'weak_password'],
  [OwnerRequiredError, 403, 'owner_required'],
  [MemberElsewhereError, 409, 'member_elsewhere'],
  [StaffMemberError, 409, 'staff_member'],
  [OwnResetError, 422, 'not_on_yourself'],
  [OwnerNotAdminError, 422, 'owner_not_admin'],
  [ConversationNotFoundError, 404, 'conversation_not_found'],
  [MediaNotFoundError, 404, 'media_not_found'],
  [StaffSessionNotFoundError, 404, 'session_not_found'],
  [SessionUnknownError, 409, 'session_unknown'],
  [ContactNotFoundError, 404, 'contact_not_found'],
  [TagNotFoundError, 404, 'tag_not_found'],
  [QuickReplyNotFoundError, 404, 'quick_reply_not_found'],
  [StageNotFoundError, 404, 'stage_not_found'],
  [AgentDocumentNotFoundError, 404, 'agent_document_not_found'],
  [AgentDocumentLimitError, 409, 'agent_document_limit'],
  [AgentUnavailableError, 409, 'agent_unavailable'],
  [AiModelListError, 409, 'ai_models_outdated'],
  [AiModelKeyMissingError, 409, 'ai_model_key_missing'],
  [AssigneeCannotAttendError, 422, 'assignee_cannot_attend'],
  [OrderNotFoundError, 404, 'order_not_found'],
  [OrderNotEditableError, 409, 'order_not_editable'],
  [OrderWithoutLinesError, 409, 'order_without_lines'],
  [OrderQuantityError, 422, 'order_quantity'],
  [NotAPaymentFileError, 422, 'not_a_payment_file'],
  [PaymentReferenceRequiredError, 409, 'payment_reference_required'],
  [PaymentReferenceUsedError, 409, 'payment_reference_used'],
  [SaleReceiptNotFoundError, 404, 'sale_receipt_not_found'],
  [ReceiptAlreadyIssuedError, 409, 'receipt_already_issued'],
  [InvalidPictureError, 422, 'invalid_picture'],
  [PaymentMethodNotFoundError, 404, 'payment_method_not_found'],
  [PaymentMethodOrderError, 422, 'order_mismatch'],
  [PlanNotFoundError, 404, 'plan_not_found'],
  [PlanInUseError, 409, 'plan_in_use'],
  [MentionNotMemberError, 422, 'mention_not_member'],
  [UnknownTagError, 422, 'unknown_tag'],
  [OwnerNotMemberError, 422, 'owner_not_member'],
  [CustomFieldNotFoundError, 404, 'custom_field_not_found'],
  [FieldLimitError, 409, 'field_limit'],
  [InvalidCustomFieldError, 422, 'invalid_field'],
  [InvalidCustomValueError, 422, 'invalid_field_value'],
  [UnknownBusinessTypeError, 422, 'unknown_business_type'],
  [ServiceWindowClosedError, 422, 'service_window_closed'],
  [TemplateNotUsableError, 422, 'template_not_usable'],
  [InvalidTemplateError, 422, 'invalid_template'],
  [ConcurrentSendError, 409, 'send_in_progress'],
  [InvalidPhoneError, 422, 'invalid_phone'],
  [ConversationTakenError, 409, 'conversation_taken'],
]

/** Constraint violations the client can act on, by constraint name. */
const CONSTRAINT_CONFLICTS: Record<string, string> = {
  tags_tenant_name_key: 'tag_name_taken',
  quick_replies_tenant_shortcut_key: 'shortcut_taken',
  agent_documents_tenant_template_key: 'agent_document_exists',
  pipeline_stages_tenant_name_key: 'stage_name_taken',
  contacts_stage_fk: 'stage_in_use',
  contacts_tenant_channel_wa_id_key: 'contact_exists',
  // An admin naming a number of another company: the composite key refuses it.
  contacts_channel_fk: 'unknown_channel',
  // A person of another company: the service refuses it first; the composite key would too.
  contacts_owner_fk: 'owner_not_member',
  custom_fields_tenant_entity_label_key: 'field_label_taken',
  custom_field_options_value_key: 'field_option_taken',
  custom_field_categories_category_fk: 'unknown_category',
  tenants_business_type_business_types_code_fk: 'unknown_business_type',
  business_types_label_key: 'business_type_exists',
  message_templates_tenant_waba_name_language_key: 'template_exists',
  product_variants_tenant_sku_key: 'sku_taken',
  product_categories_tenant_name_key: 'category_name_taken',
  products_category_fk: 'category_in_use',
  invitations_open_email_key: 'invitation_exists',
  platform_invitations_open_email_key: 'invitation_exists',
  membership_channels_channel_fk: 'unknown_channel',
  users_email_unique: 'email_in_use',
  channel_accounts_phone_number_id_unique: 'phone_number_taken',
  variant_types_tenant_name_key: 'variant_type_name_taken',
  variant_options_type_value_key: 'variant_option_taken',
  product_variants_product_option_key: 'variant_option_repeated',
  products_variant_type_fk: 'variant_type_in_use',
  product_variants_option_fk: 'variant_option_in_use',
  product_variants_product_type_fk: 'variant_type_locked',
  product_variants_product_type_2_fk: 'variant_type_locked',
  product_variants_product_type_3_fk: 'variant_type_locked',
  product_variants_option_2_fk: 'variant_option_in_use',
  product_variants_option_3_fk: 'variant_option_in_use',
  products_variant_type_2_fk: 'variant_type_in_use',
  products_variant_type_3_fk: 'variant_type_in_use',
  product_variants_stock_check: 'insufficient_stock',
  stock_movements_sign_check: 'invalid_movement',
  // Two people saving the same reference at once: the service checks first, the index has the last word.
  orders_paid_reference_key: 'payment_reference_used',
  // The owner stays an active admin (the service refuses first); one owner per company.
  memberships_owner_check: 'owner_protected',
  memberships_one_owner_key: 'owner_exists',
  // Two plans with the same name (any case): the index is the only check, so it holds under races too.
  platform_plans_name_key: 'plan_name_taken',
  // A plan companies are on, deleted between the count and the delete: the foreign key says no.
  company_subscriptions_plan_id_platform_plans_id_fk: 'plan_in_use',
  subscription_charges_plan_id_platform_plans_id_fk: 'plan_in_use',
  subscription_payments_one_in_review: 'payment_in_review',
  subscription_payments_reference_unique: 'subscription_reference_used',
}
// 23505 unique, 23503 foreign key, 23514 check.
const CONFLICT_CODES = new Set(['23505', '23503', '23514'])

export function toApiError(error: unknown): ApiError | null {
  if (error instanceof ApiError) return error
  // Why Meta refused is the code; Meta's own message goes to the server log only.
  if (error instanceof MetaRefusedError) return new ApiError(422, error.code, error.message, error.detail)
  if (error instanceof SignupExchangeError) return new ApiError(422, error.code, error.message, error.detail)
  // A payment to Vortomi that breaks a rule says which (documentations/18 §5).
  if (error instanceof PaymentRuleError) return new ApiError(error.status, error.code, error.message)
  if (error instanceof PaymentFormError) return new ApiError(422, error.code, error.message)
  if (error instanceof ExemptionRuleError) return new ApiError(error.status, error.code, error.message)
  if (error instanceof ChannelRemovalError) return new ApiError(error.status, error.code, error.message)
  if (error instanceof MemberEmailError) return new ApiError(error.status, error.code, error.message)
  if (error instanceof CatalogConnectionError) return new ApiError(error.status, error.code)
  // The company's own system could not be read: which of the usual reasons; its own words stay in our log.
  if (error instanceof CatalogSourceError) return new ApiError(422, error.code, error.message, error.message)
  for (const [type, status, code] of DOMAIN_ERRORS) {
    if (error instanceof type) return new ApiError(status, code, error.message)
  }
  // Drizzle wraps the driver error; the Postgres code and constraint are on the cause.
  const cause = (error as { cause?: { code?: string; constraint?: string; constraint_name?: string } } | null)?.cause
  const constraint = cause?.constraint ?? cause?.constraint_name
  const conflict = constraint ? CONSTRAINT_CONFLICTS[constraint] : undefined
  if (cause?.code && CONFLICT_CODES.has(cause.code) && conflict) return new ApiError(409, conflict)
  return null
}
