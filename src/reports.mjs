const statuses = ['pending', 'approved', 'rejected', 'cancelled', 'completed'];

export function createReports(pool, accounts) {
  return {
    async appointments(digest, { from, to, status, page }) {
      const { university_id: universityId } = await accounts.session(digest, 'admin');
      const [appointmentResult, accountResult] = await Promise.all([
        pool.query(`
          WITH scoped AS NOT MATERIALIZED (
            SELECT a.id, a.student_id, a.doctor_id, a.status, a.starts_at, a.ends_at, u.time_zone
            FROM appointments a JOIN universities u ON u.id = a.university_id
            WHERE a.university_id = $1
              AND ($2::date IS NULL OR a.starts_at >= ($2::date::timestamp AT TIME ZONE u.time_zone))
              AND ($3::date IS NULL OR a.starts_at < (($3::date + 1)::timestamp AT TIME ZONE u.time_zone))
          ), listed AS (
            SELECT a.id::text, a.status, a.starts_at, a.ends_at, a.time_zone, d.name_ar, d.name_en, s.full_name
            FROM scoped a
            JOIN doctors d ON (d.university_id, d.user_id) = ($1, a.doctor_id)
            JOIN students s ON (s.university_id, s.user_id) = ($1, a.student_id)
            WHERE $4::appointment_status IS NULL OR a.status = $4::appointment_status
            ORDER BY a.starts_at DESC, a.id DESC LIMIT 26 OFFSET $5
          )
          SELECT coalesce((SELECT json_agg(listed ORDER BY starts_at DESC, id::bigint DESC) FROM listed), '[]') AS appointments,
            coalesce((SELECT json_object_agg(status, total::text) FROM (
              SELECT status, count(*) AS total FROM scoped GROUP BY status
            ) grouped), '{}') AS breakdown
        `, [universityId, from ?? null, to ?? null, status ?? null, (page - 1) * 25]),
        pool.query(`
          SELECT role, state, count(*) AS count FROM users WHERE university_id = $1 GROUP BY role, state
        `, [universityId]),
      ]);
      const { appointments, breakdown } = appointmentResult.rows[0];
      return {
        counts: Object.fromEntries(statuses.map(status => [status, breakdown[status] ?? '0'])),
        accounts: accountResult.rows,
        appointments: appointments.slice(0, 25),
        hasNext: appointments.length > 25,
      };
    },
  };
}
