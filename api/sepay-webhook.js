import nodemailer from 'nodemailer';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const SUPABASE_URL = process.env.SUPABASE_URL || 'https://bqwtyeupvwtxayeuicbj.supabase.co';
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SERVICE_KEY) {
    console.error('[SePay Webhook] Missing SUPABASE_SERVICE_ROLE_KEY');
    return res.status(500).json({ error: 'Missing SUPABASE_SERVICE_ROLE_KEY' });
  }

  const body = req.body || {};
  console.log('[SePay Webhook] Payload received:', JSON.stringify(body));

  if (body.transferType && body.transferType !== 'in') {
    return res.status(200).json({ ok: true, reason: 'not_in' });
  }

  const text = `${body.content || ''} ${body.description || ''}`.toUpperCase();
  const match = text.match(/TVCT\d{6}/);
  if (!match) {
    console.log('[SePay Webhook] No TVCT order code found:', text);
    return res.status(200).json({ ignored: true, text });
  }

  const orderCode = match[0];
  const amount = Number(body.transferAmount || 0);
  const headers = {
    'apikey': SERVICE_KEY,
    'Authorization': `Bearer ${SERVICE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  try {
    const orderRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?order_code=eq.${orderCode}&select=*`,
      { headers }
    );
    const orders = await orderRes.json();
    const order = Array.isArray(orders) ? orders[0] : null;

    if (!order) {
      console.warn(`[SePay Webhook] Order not found in Supabase: ${orderCode}`);
      return res.status(200).json({ ok: true, warning: 'order_not_found', orderCode });
    }

    if (order.status === 'paid') {
      console.log(`[SePay Webhook] Order already paid: ${orderCode}`);
      return res.status(200).json({ ok: true, alreadyPaid: true, orderCode });
    }

    if (amount < Number(order.total_amount || 0)) {
      console.warn(`[SePay Webhook] Insufficient amount for ${orderCode}: got ${amount}, expected ${order.total_amount}`);
      return res.status(200).json({ insufficient: true, orderCode, amount, expected: order.total_amount });
    }

    // 1. Cập nhật trạng thái đơn hàng sang paid
    const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?id=eq.${order.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'paid' })
    });
    if (!patchRes.ok) {
      const errTxt = await patchRes.text();
      throw new Error(`Failed to update order status: ${errTxt}`);
    }

    // 2. Mở khóa tài sản vào bảng user_assets
    const items = Array.isArray(order.items) ? order.items : [];
    const assets = items.map(item => ({
      user_id: order.user_id || null,
      user_email: order.user_email,
      asset_type: item.type || 'item',
      asset_name: item.name,
      drive_url: item.url
    }));

    if (assets.length > 0) {
      const assetRes = await fetch(`${SUPABASE_URL}/rest/v1/user_assets`, {
        method: 'POST',
        headers,
        body: JSON.stringify(assets)
      });
      if (!assetRes.ok) {
        const assetErr = await assetRes.text();
        console.error('[SePay Webhook] Failed to insert user_assets:', assetErr);
      }
    }

    // 3. Gửi Email chứa link Google Drive qua Gmail (thuviencongthuc@gmail.com)
    let emailSent = false;
    let emailError = null;
    const GMAIL_USER = process.env.GMAIL_USER || 'thuviencongthuc@gmail.com';
    const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

    if (GMAIL_APP_PASSWORD && order.user_email) {
      try {
        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: {
            user: GMAIL_USER,
            pass: GMAIL_APP_PASSWORD.replace(/\s+/g, '')
          }
        });

        const itemsHtml = items.map((item, idx) => `
          <tr>
            <td style="padding: 12px; border-bottom: 1px solid #e7e5e4; font-size: 14px; color: #1c1917;">
              <strong>${idx + 1}. ${item.name}</strong>
              <div style="font-size: 12px; color: #78716c; margin-top: 2px;">${item.type === 'group' ? 'Trọn bộ thư mục nhóm công thức (PDF)' : 'Bản công thức kinh doanh độc lập (PDF)'}</div>
            </td>
            <td style="padding: 12px; border-bottom: 1px solid #e7e5e4; text-align: right; white-space: nowrap;">
              <a href="${item.url}" target="_blank" style="display: inline-block; padding: 8px 14px; background-color: #059669; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 13px;">Mở file PDF</a>
            </td>
          </tr>
        `).join('');

        const mailHtml = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e7e5e4; border-radius: 12px; overflow: hidden; background-color: #ffffff;">
            <div style="background: linear-gradient(135deg, #ea580c, #dc2626); padding: 24px; color: #ffffff;">
              <h2 style="margin: 0; font-size: 20px;">Thanh Toán Thành Công – Thư Viện Công Thức</h2>
              <p style="margin: 6px 0 0; font-size: 13px; opacity: 0.95;">Mã đơn hàng: <strong>${orderCode}</strong> • Đã thanh toán: <strong>${amount.toLocaleString('vi-VN')}đ</strong></p>
            </div>
            <div style="padding: 24px; color: #292524; line-height: 1.6;">
              <p style="margin-top: 0;">Chào bạn,</p>
              <p>Cảm ơn bạn đã tin tưởng lựa chọn <strong>Thư Viện Công Thức (thuviencongthuc.com)</strong>. Hệ thống đã xác nhận thanh toán tự động và mở khóa toàn bộ tài liệu công thức kinh doanh của bạn dưới đây:</p>
              
              <table style="width: 100%; border-collapse: collapse; margin: 18px 0; background-color: #fafaf9; border-radius: 8px; overflow: hidden;">
                ${itemsHtml}
              </table>

              <div style="background-color: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 14px; font-size: 13px; color: #92400e; margin: 18px 0;">
                <strong>Lưu ý lưu trữ vĩnh viễn:</strong> Toàn bộ công thức cũng đã được lưu sẵn trong mục <strong>Tài sản</strong> trên website <a href="https://thuviencongthuc.com" style="color: #b45309; font-weight: bold;">thuviencongthuc.com</a> khi bạn đăng nhập bằng email <strong>${order.user_email}</strong>.
              </div>

              <p style="font-size: 13px; color: #57534e; margin-bottom: 0;">
                Nếu cần hỗ trợ kỹ thuật hoặc tư vấn vận hành quán, bạn nhắn trực tiếp Zalo hỗ trợ: <strong style="color: #1c1917;">0905 508 121</strong>.<br/>
                Chúc bạn khai trương hồng phát và kinh doanh đắt khách!
              </p>
            </div>
            <div style="background-color: #f5f5f4; padding: 14px 24px; font-size: 12px; color: #78716c; text-align: center;">
              Thư Viện Công Thức • 73 Huỳnh Thúc Kháng, P.2, TP. Bảo Lộc, Lâm Đồng • thuviencongthuc.com
            </div>
          </div>
        `;

        await transporter.sendMail({
          from: `"Thư Viện Công Thức" <${GMAIL_USER}>`,
          to: order.user_email,
          subject: `[Thư Viện Công Thức] Mở khóa công thức đơn hàng #${orderCode}`,
          html: mailHtml
        });

        emailSent = true;
        console.log(`[SePay Webhook] Email sent to ${order.user_email} for ${orderCode}`);
      } catch (mailErr) {
        emailError = mailErr.message;
        console.error('[SePay Webhook] Email error:', mailErr);
      }
    } else {
      console.warn('[SePay Webhook] Skipped email: missing GMAIL_APP_PASSWORD or user_email');
    }

    return res.status(200).json({
      success: true,
      orderCode,
      emailSent,
      ...(emailError ? { emailError } : {})
    });
  } catch (err) {
    console.error('[SePay Webhook] Fatal error:', err);
    return res.status(500).json({ error: err.message });
  }
}
