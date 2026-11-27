// 领域错误：用稳定的 code 供调用方分支处理，message 仅用于人工排障。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const ErrorCode = Object.freeze({
  NOT_ENTERED: 'NOT_ENTERED',                 // 票根未实际检票，不能授予权益
  ISSUANCE_FROZEN: 'ISSUANCE_FROZEN',         // 误读更正到达后不得新签发
  WINDOW_CLOSED: 'WINDOW_CLOSED',             // 不在使用窗口内
  NOT_STACKABLE: 'NOT_STACKABLE',             // 未互相声明可叠用 / 同品类互斥
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',         // 赞助活动预算不足
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',           // 离线柜台额度不足
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',           // 票根本人权益限额不足
  CONFLICT: 'CONFLICT',                       // 并发版本冲突
  CREDENTIAL_UNKNOWN: 'CREDENTIAL_UNKNOWN',   // 设备报回的凭据无法识别
  CREDENTIAL_VOID: 'CREDENTIAL_VOID',         // 凭据已显式作废
  QUOTA_RECLAIMED: 'QUOTA_RECLAIMED',         // 额度收回后发生的离线使用
  REUSE_NOT_ALLOWED: 'REUSE_NOT_ALLOWED',     // 约定不可再用或窗口已过
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_REPORTED: 'ALREADY_REPORTED',       // 同一回执重复报回
});

/**
 * 并发冲突：收银员必须看到三种出路——按原价确认、等待核对、放弃。
 * 先前已获授权的使用保留在 currentQuote 中，不会被覆盖。
 */
export class ConflictError extends DomainError {
  constructor(currentQuote, details = {}) {
    super(ErrorCode.CONFLICT, '权益版本已变化，存在并发提交', {
      options: ['confirmOriginal', 'waitReview', 'abandon'],
      currentQuote,
      ...details,
    });
  }
}
