import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { usePublicLegal } from '../hooks/usePublicLegal';
import './LegalPage.css';

type Kind = 'terms' | 'privacy';
type Statement = { intro: string; sections: [string, string][] };

// Keep these paired statements in the lazy route, not in the startup locale bundle.
const statements: Record<'zh' | 'en', Record<Kind, Statement>> = {
  zh: {
    terms: {
      intro: '这些条款说明如何使用本站的 AIGX 模型网关、网页聊天、钱包及相关服务。不同 AIGX 实例由各自的站点运营方提供。',
      sections: [
        ['账号和 API 密钥', '请保护账号、密码和 API 密钥，不要在公开代码或聊天中分享密钥。如果发现异常调用，请及时停用或更换密钥，并通过本站已开放的客服入口联系运营方。'],
        ['模型和服务可用性', '可用模型、限额和价格以本站实际展示为准。模型由不同供应商提供，可能因渠道状态、供应商规则或维护而变化。AI 可能给出错误或不完整的内容，使用前请自行核实；不应把输出作为医疗、法律或投资等重要决定的唯一依据。'],
        ['充值、套餐和用量', '下单前请核对所选支付方式、币种、金额、额度、套餐期限和适用规则。实际用量可在用量日志查看，付款和余额变动可在订单及钱包核对。如果记录不一致或需要处理订单，请通过可用的订单求助或工单入口联系运营方；本站不在本页承诺统一的退款条件。'],
        ['合规使用', '请仅提交你有权处理和分享的内容，遵守适用规定和相关供应商规则。不要盗用账号或密钥、干扰服务、绕过访问限制，或利用本站侵犯他人的隐私及其他权利。'],
        ['运营方与联系', '本站运营方负责实际提供服务、处理账号和订单问题。涉及服务或数据的疑问，可通过本站已开放的工单或客服入口联系。'],
      ],
    },
    privacy: {
      intro: '本政策说明本站在提供 AIGX 服务时可能处理哪些信息、用途是什么，以及你可以在哪里管理账号和提出请求。',
      sections: [
        ['账号与登录', '注册和登录会处理邮箱或用户名、认证信息和会话信息。启用第三方登录时，本站会接收该服务返回、用于识别账号的信息；用到邮件验证、验证码或多因素认证时，也会处理完成验证所需的信息。浏览器可能保存登录会话和界面偏好。'],
        ['模型请求与日志', '为生成回复，网关会把使用该模型所需的输入、附件或上下文转发给实际处理请求的模型供应商。本站可能记录模型、请求时间、状态、用量、费用、IP 地址等。根据功能和部署设置，请求日志也可能包含对话片段或请求与响应的排查信息。请勿发送密码、API 密钥或无权分享的敏感内容。'],
        ['订单与消息', '充值、订阅和兑换会产生订单、金额、状态及钱包记录。选择第三方支付时，支付服务商会按其流程处理支付信息，并向本站返回订单状态等处理所需的信息。提交工单或反馈时，本站会处理你提供的内容及回复。'],
        ['访问、保留与共享', '本站用这些信息提供服务、认证账号、结算费用、排查故障及保障安全。经授权的运维人员可能为支持或安全需要查看相关记录。记录保留和备份取决于本站部署、运营安排及适用要求。实际参与处理的模型、登录、邮件和支付服务商也有各自的数据处理规则。'],
        ['你的选择和请求', '登录后可在个人中心管理可编辑的账号信息，在密钥、订单和用量页面查看相应记录。也可通过本站已开放的工单或客服入口向运营方提出访问、更正或删除等请求；处理前可能需要核实身份。'],
      ],
    },
  },
  en: {
    terms: {
      intro: 'These terms explain how to use this site’s AIGX model gateway, web chat, wallet and related services. Each AIGX deployment is provided by its own site operator.',
      sections: [
        ['Accounts and API keys', 'Protect your account, password and API keys. Do not share your keys in public code or chats. If you notice unexpected usage, revoke or rotate the key and contact the operator through the site’s available support channel.'],
        ['Models and availability', 'Refer to the site for available models, limits and prices. Models come from different providers and availability may change with provider rules, routing or maintenance. AI can give inaccurate or incomplete answers. Verify its output and do not use it as the sole basis for medical, legal, investment or other important decisions.'],
        ['Top-ups, plans and usage', 'Before ordering, check the selected payment method, currency, amount, credits, plan term and applicable rules. Review usage in your logs and payments and balance changes in Orders and Wallet. For discrepancies or help with an order, use the available order support or ticket channel. This page does not promise a uniform refund policy across deployments.'],
        ['Acceptable use', 'Only submit content you are authorized to process and share. Follow applicable rules and relevant provider requirements. Do not misuse accounts or keys, disrupt the service, bypass access restrictions or violate others’ privacy or rights.'],
        ['Operator and support', 'This site’s operator provides the service and handles account and order issues. For questions about the service or your data, use the available ticket or support channel.'],
      ],
    },
    privacy: {
      intro: 'This policy describes the information this site may handle when providing AIGX, how it uses that information, and where to manage your account or submit requests.',
      sections: [
        ['Accounts and sign-in', 'Registration and sign-in process an email address or username, authentication details and session information. If third-party sign-in is enabled, the site receives information from that service to identify the account. Email verification, CAPTCHA and multi-factor authentication process the information needed for verification. Your browser may store your login session and interface preferences.'],
        ['Model requests and logs', 'To generate a response, the gateway sends the inputs, attachments or context needed for the chosen model to the provider that handles the request. The site may record the model, request time, status, usage, cost and IP address. Depending on features and deployment settings, logs may also contain conversation excerpts or diagnostic request and response details. Do not send passwords, API keys or sensitive content you are not authorized to share.'],
        ['Orders and messages', 'Top-ups, subscriptions and redemptions generate order, amount, status and wallet records. When you choose a third-party payment service, it processes payments through its own flow and sends the site information needed to reconcile order status. Support tickets and feedback are handled along with any replies.'],
        ['Access, retention and sharing', 'The site uses this information to provide the service, authenticate accounts, bill usage, troubleshoot and keep the service safe. Authorized staff may view relevant records for support or security. Retention and backups depend on the deployment, the operator’s policies and applicable requirements. The model, identity, email and payment providers involved in processing have their own data practices.'],
        ['Your choices and requests', 'After signing in, manage editable account information in your profile and review records on the Keys, Orders and Usage pages. You can also ask the operator for access, correction or deletion through the site’s available support channel. The operator may need to verify your identity before acting.'],
      ],
    },
  },
};

export default function LegalPage({ kind }: { kind: Kind }): JSX.Element {
  const { i18n } = useTranslation();
  const { state: legal, retry } = usePublicLegal();
  const isEnglish = (i18n.resolvedLanguage ?? i18n.language ?? '').startsWith('en');
  const copy = statements[isEnglish ? 'en' : 'zh'][kind];
  const terms = isEnglish ? 'Terms of use' : '使用条款';
  const privacy = isEnglish ? 'Privacy policy' : '隐私政策';
  const title = kind === 'terms' ? terms : privacy;
  const showTerms = legal.status === 'ready' && legal.data.terms_enabled;
  const showPrivacy = legal.status === 'ready' && legal.data.privacy_enabled;
  const enabled = kind === 'terms' ? showTerms : showPrivacy;
  const custom = legal.status === 'ready' ? legal.data[`${kind}_text`] : '';
  const availability = isEnglish
    ? 'This service is not available for use in mainland China.'
    : '本服务不面向中国大陆地区提供，请勿在中国大陆地区使用。';

  useEffect(() => {
    const before = document.title;
    document.title = title + ' · AIGX';
    return () => { document.title = before; };
  }, [title]);

  return (
    <div className="legal-page">
      <header className="legal-page-header">
        <Link className="legal-brand" to="/login">AIGX</Link>
        {(showTerms || showPrivacy) && (
          <nav aria-label={isEnglish ? 'Legal documents' : '法律文件'}>
            {showTerms && <Link to="/terms" aria-current={kind === 'terms' ? 'page' : undefined}>{terms}</Link>}
            {showPrivacy && <Link to="/privacy" aria-current={kind === 'privacy' ? 'page' : undefined}>{privacy}</Link>}
          </nav>
        )}
      </header>
      <main className="legal-page-content" lang={isEnglish ? 'en' : 'zh-CN'} aria-labelledby="legal-title">
        <h1 id="legal-title">{title}</h1>
        {legal.status === 'loading' && <p role="status">{isEnglish ? 'Loading…' : '加载中…'}</p>}
        {legal.status === 'error' && (
          <div className="legal-state">
            <p role="alert">{isEnglish ? 'Could not load this document.' : '暂时无法加载这份文件。'}</p>
            <button type="button" className="btn btn-secondary" onClick={retry}>{isEnglish ? 'Retry' : '重试'}</button>
          </div>
        )}
        {legal.status === 'ready' && !enabled && (
          <p role="status">{isEnglish ? 'This document is not publicly available.' : '这份文件未公开。'}</p>
        )}
        {enabled && (
          <>
            {kind === 'terms' && <p className="legal-availability">{availability}</p>}
            {legal.status === 'ready' && legal.data.operator_location === 'singapore' && (
              <p className="legal-intro">
                {isEnglish ? 'The operator of this site is based in Singapore.' : '本站运营方位于新加坡。'}
              </p>
            )}
            {custom.trim() ? <div className="legal-custom">{custom}</div> : (
              <>
                <p className="legal-intro">{copy.intro}</p>
                {copy.sections.map(([heading, prose]) => (
                  <section key={heading}>
                    <h2>{heading}</h2>
                    <p>{prose}</p>
                  </section>
                ))}
              </>
            )}
          </>
        )}
        <footer>
          <Link to="/login">{isEnglish ? 'Back to sign-in' : '返回登录'}</Link>
        </footer>
      </main>
    </div>
  );
}
