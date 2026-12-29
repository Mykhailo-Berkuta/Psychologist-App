"use strict";

// Current allocation determines the client ledger; origin is historical
// context and never another charge. Do not expose a cross-client origin.
async function paymentHistory(query,clientId,consultationId=null){
  return query(`SELECT p.payment_id,p.receipt_number,p.payment_type,p.payment_method,
    DATE_FORMAT(p.payment_date,'%Y-%m-%d') AS payment_date,
    CASE WHEN p.payment_type='Повернення' THEN -p.amount ELSE p.amount END AS signed_amount,
    p.consultation_id,DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i') AS consultation_date,
    origin.consultation_id AS origin_id,DATE_FORMAT(origin.consultation_date,'%Y-%m-%d %H:%i') AS origin_date,
    (p.origin_consultation_id IS NOT NULL AND origin.consultation_id IS NULL) AS origin_scope_mismatch
    FROM Payment p JOIN Consultation c ON c.consultation_id=p.consultation_id
    LEFT JOIN Consultation origin ON origin.consultation_id=p.origin_consultation_id AND origin.client_id=c.client_id
    WHERE c.client_id=? ${consultationId==null?"":"AND c.consultation_id=?"}
    ORDER BY p.payment_date DESC,p.payment_id DESC`,[clientId,...(consultationId==null?[]:[consultationId])]);
}
module.exports={paymentHistory};
