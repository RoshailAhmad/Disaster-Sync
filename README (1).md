<div align="center">

# 🚨 Disaster-Sync

**Smart Disaster Response MIS: a full-stack system for coordinating disaster response: emergency reports, rescue teams, hospitals, relief supplies and finances in one place**

![Node.js](https://img.shields.io/badge/Node.js-Express-339933?logo=node.js&logoColor=white)
![SQL Server](https://img.shields.io/badge/SQL%20Server-T--SQL-CC2927?logo=microsoftsqlserver&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-Frontend-F7DF1E?logo=javascript&logoColor=black)
![JWT](https://img.shields.io/badge/Auth-JWT%20%2B%20RBAC-000000?logo=jsonwebtokens&logoColor=white)

[The problem](#-the-problem) •
[Features](#-features) •
[Architecture](#-architecture) •
[Database](#-database-design) •
[API](#-api-reference) •
[Installation](#-installation) •
[Security](#-security)

</div>

---

## 💡 The problem

When floods or earthquakes hit, response teams often coordinate through phone calls, WhatsApp groups and spreadsheets. As a result:

- emergency reports get lost or handled twice
- the nearest rescue team isn't always the one sent
- injured people are taken to hospitals that are already full
- relief supplies run out in one warehouse while another has plenty
- donations and spending are hard to track and audit

**Disaster-Sync** puts all of this in one system, with a role for each person involved: emergency operators, field officers, warehouse managers, finance officers and administrators.

---

## ✨ Features

| | Module | What it does |
|---|---|---|
| 🆘 | **Emergency reports** | Log incidents by disaster type, severity and location, track their status, and see a live dashboard of active emergencies with statistics. |
| 🚑 | **Rescue dispatch** | Finds the **nearest available rescue teams** to an incident using the Haversine distance formula on GPS coordinates, assigns them, and keeps each team's assignment history. |
| 🏥 | **Hospital coordination** | Tracks bed capacity and occupancy, finds the **best available hospital** (most free beds, fewest critical patients), and manages patient admissions and condition updates. |
| 📦 | **Relief resources** | Manages warehouses and inventory, flags low stock automatically, and handles resource requests and allocation to incidents. |
| 💰 | **Finance** | Records donations, expenses and procurement as transactions, with a reference number and approver for each. |
| ✅ | **Approval workflow** | Resource requests and spending go through approval, with approve or reject decisions and a full history for each request. |
| 👥 | **Users and roles** | 5 roles and 10 permissions control what each user can see and do. Admins manage users, activate or deactivate accounts, and view notifications. |
| 📜 | **Audit log** | Every important change is recorded: who made it, what changed (old and new values), when, and from which IP address. |
| 📊 | **MIS report** | A management report that summarises activity across all modules. |

---

## 🏗️ Architecture

```mermaid
flowchart LR
    U[👤 Browser<br/>HTML, CSS, JavaScript] -->|REST API + JWT| S[🟢 Express server<br/>Node.js]
    subgraph S2[Backend]
      S --> M[🔐 Middleware<br/>Helmet, CORS, rate limits,<br/>JWT check, permission check]
      M --> R[Routes]
      R --> C[Controllers<br/>business logic]
      C --> A[📜 Audit logger]
    end
    C -->|parameterised queries| D[(🗄️ SQL Server<br/>24 tables, 5 views,<br/>5 triggers, 22 indexes)]
    A --> D
```

The browser front end is served by the same Express server, so the whole app runs from one command.

### Example: dispatching a rescue team

```mermaid
sequenceDiagram
    actor O as Emergency Operator
    participant API as Express API
    participant DB as SQL Server
    O->>API: Log emergency report (type, severity, location)
    API->>DB: Save report + audit entry
    O->>API: GET /rescue/nearest/:reportId
    API->>DB: Haversine distance from report to every available team
    DB-->>API: Teams sorted by distance (km)
    O->>API: POST /rescue/assign
    API->>DB: Create assignment
    Note over DB: Trigger marks the team as assigned
    API-->>O: Team dispatched
```

---

## 🗄️ Database design

The database is built in **Microsoft SQL Server** using T-SQL, with the logic split into separate scripts.

| Object | Count | Examples |
|---|---|---|
| **Tables** | 24 | `emergency_report`, `rescue_team`, `team_assignment`, `hospital`, `patient`, `warehouse`, `inventory`, `resource_request`, `transaction`, `approval`, `audit_log`, `user`, `role`, `permission` |
| **Views** | 5 | `v_active_emergencies`, `v_hospital_capacity`, `v_low_stock_alerts`, `v_financial_summary`, `v_user_roles` |
| **Triggers** | 5 | see below |
| **Indexes** | 22 | on the columns used most for filtering and joins |

<details>
<summary><b>Triggers: rules the database enforces by itself</b></summary>
<br>

| Trigger | What it does |
|---|---|
| `trg_prevent_negative_inventory` | Blocks any update that would make stock go below zero |
| `trg_inventory_low_stock` | Raises a notification when stock falls below its threshold |
| `trg_team_assigned` | Marks a rescue team as assigned when it's dispatched |
| `trg_team_completed` | Marks the team as available again when its assignment is completed |
| `trg_er_updated_at` | Keeps the "last updated" time of emergency reports current |

</details>

<details>
<summary><b>Tables by module</b></summary>
<br>

| Module | Tables |
|---|---|
| Security | `user`, `user_phone`, `role`, `permission`, `user_role`, `role_permission`, `login_session`, `audit_log` |
| Emergencies | `disaster_type`, `emergency_report` |
| Rescue | `rescue_team`, `team_assignment`, `team_history` |
| Hospitals | `hospital`, `patient` |
| Resources | `resource`, `warehouse`, `inventory`, `resource_request`, `resource_allocation` |
| Finance | `transaction` |
| Approvals | `approval`, `approval_history`, `notification` |

</details>

<details>
<summary><b>Roles and permissions</b></summary>
<br>

| Role | Responsibility |
|---|---|
| Administrator | Full system access |
| Emergency Operator | Manage emergency reports and dispatch teams |
| Field Officer | Submit reports and view assignments |
| Warehouse Manager | Manage inventory and resource allocation |
| Finance Officer | Manage transactions, budgets and donations |

**Permissions:** `CREATE_USER`, `DELETE_USER`, `VIEW_ALL_REPORTS`, `ASSIGN_TEAM`, `MANAGE_INVENTORY`, `APPROVE_RESOURCE_REQ`, `MANAGE_FINANCE`, `VIEW_AUDIT_LOG`, `SUBMIT_REPORT`, `VIEW_OWN_REPORTS`

</details>

---

## 🔌 API reference

48 REST endpoints, grouped by module. All routes except login and the health check need a JWT, and many also need a specific permission.

<details>
<summary><b>Authentication</b> <code>/api/auth</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| POST | `/login` | Log in and receive a JWT |
| POST | `/logout` | Log out |
| POST | `/register` | Create a user (needs `CREATE_USER`) |
| GET | `/me` | Current user, roles and permissions |

</details>

<details>
<summary><b>Emergencies</b> <code>/api/emergency</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/` | List reports (filter by status) |
| GET | `/active-dashboard` | Active emergencies for the dashboard |
| GET | `/stats` | Emergency statistics |
| GET | `/disaster-types` | Disaster types |
| GET | `/:id` | One report |
| POST | `/` | Create a report |
| PATCH | `/:id/status` | Update a report's status |

</details>

<details>
<summary><b>Rescue</b> <code>/api/rescue</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/teams` | Rescue teams and availability |
| GET | `/nearest/:reportId` | Available teams sorted by distance from an incident |
| GET | `/history/:teamId` | A team's history |
| POST | `/assign` | Assign a team to an incident |
| PATCH | `/assignment/:id/status` | Update an assignment's status |

</details>

<details>
<summary><b>Hospitals</b> <code>/api/hospitals</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/` | Hospitals with capacity and occupancy |
| GET | `/best-available` | Hospital with the most free beds and fewest critical patients |
| GET | `/:id/patients` | A hospital's patients |
| POST | `/admit` | Admit a patient |
| PATCH | `/patient/:id/status` | Update a patient's condition or status |

</details>

<details>
<summary><b>Resources</b> <code>/api/resources</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/` | Resource catalogue |
| GET | `/inventory` | Stock by warehouse |
| GET | `/low-stock` | Items below their threshold |
| GET | `/warehouses` | Warehouses |
| GET | `/requests` | Resource requests |
| POST | `/requests` | Request resources for an incident |
| PATCH | `/inventory` | Update stock |
| POST | `/allocate` | Allocate resources to a request |

</details>

<details>
<summary><b>Finance</b> <code>/api/finance</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/transactions` | All transactions |
| GET | `/budget` | Budget status |
| GET | `/summary` | Financial summary |
| POST | `/donation` | Record a donation |
| POST | `/expense` | Record an expense |
| POST | `/procurement` | Record a procurement |

</details>

<details>
<summary><b>Approvals</b> <code>/api/approvals</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/` | Approvals (filter by status) |
| GET | `/:id/history` | Decision history for one approval |
| POST | `/` | Submit a request for approval |
| PATCH | `/:id/approve` | Approve |
| PATCH | `/:id/reject` | Reject |

</details>

<details>
<summary><b>Administration</b> <code>/api/admin</code></summary>

| Method | Endpoint | Description |
|---|---|---|
| GET | `/notifications` | Notifications |
| PATCH | `/notifications/:id/read` | Mark a notification as read |
| GET | `/users` | Users |
| GET | `/users/:id` | One user |
| PATCH | `/users/:id/status` | Activate, deactivate or unlock a user |
| GET | `/roles` | Roles |
| GET | `/audit-logs` | Audit log (needs `VIEW_AUDIT_LOG`) |
| GET | `/mis-report` | Management summary report |

</details>

---

## 🚀 Installation

**Requirements:** Node.js 18 or later, and Microsoft SQL Server (the free Express edition works) with SQL Server Management Studio (SSMS) or Azure Data Studio.

### 1. Clone the repository
```bash
git clone https://github.com/RoshailAhmad/Disaster-Sync.git
cd Disaster-Sync
```

### 2. Create the database
Run the SQL scripts **in this order** in SSMS. The order matters because later tables refer to earlier ones.

| Step | Script | Creates |
|---|---|---|
| 1 | `db.sql` | The `disaster_mis` database |
| 2 | `table_security.sql` | Users, roles, permissions, sessions, audit log |
| 3 | `table_disaster.sql` | Disaster types and emergency reports |
| 4 | `table_hospital.sql` | Hospitals and patients |
| 5 | `table_finance.sql` | Transactions |
| 6 | `table_rescue.sql` | Rescue teams, assignments, history |
| 7 | `table_resources.sql` | Resources, warehouses, inventory, requests, allocations |
| 8 | `table_approval.sql` | Approvals, history, notifications |
| 9 | `indexes.sql` | Indexes |
| 10 | `procedures.sql` | Views |
| 11 | `triggers.sql` | Triggers |
| 12 | `data_seed.sql` | Roles, permissions and sample data |

### 3. Configure the backend
```bash
cd disaster-mis-backend
npm install
cp .env.example .env
```
Open `.env` and set your SQL Server name, username, password and a long random `JWT_SECRET`.

### 4. Set a password for the admin account
The sample users in `data_seed.sql` have placeholder passwords, so set a real one for the admin. Generate a password hash:
```bash
node -e "console.log(require('bcryptjs').hashSync('YourStrongPassword', 12))"
```
Then run this in SSMS, pasting in the hash:
```sql
USE disaster_mis;
UPDATE [user] SET [password] = '<paste-hash-here>' WHERE email = 'admin@disaster.gov.pk';
```

### 5. Start the server
```bash
npm run dev      # with auto-restart (nodemon)
# or
npm start
```
Open **http://localhost:5000** and log in as `admin@disaster.gov.pk` with the password you chose. Check that the API is running at **http://localhost:5000/health**.

---

## 🔐 Security

- **Password hashing** with bcrypt (12 rounds)
- **JWT authentication**, with roles and permissions reloaded from the database on every request, so a removed role takes effect immediately
- **Role-based access control (RBAC)** on every protected route
- **Account lockout** after 5 failed login attempts
- **Rate limiting**: 20 login attempts per 15 minutes, 300 API requests per 15 minutes
- **Secure HTTP headers** with Helmet
- **Parameterised SQL queries** throughout, to prevent SQL injection
- **Audit trail** of changes, with old and new values, user and IP address
- **Database-level rules** (triggers) that hold even if someone bypasses the API

---

## 📁 Project structure

```
Disaster-Sync/
├── db.sql, table_*.sql            # database and tables
├── indexes.sql, procedures.sql    # indexes and views
├── triggers.sql, data_seed.sql    # triggers and sample data
└── disaster-mis-backend/
    ├── server.js                  # entry point, security middleware, routes
    ├── config/db.js               # SQL Server connection (from .env)
    ├── middleware/                # JWT check, permission check, error handling
    ├── routes/                    # 8 route files, one per module
    ├── controllers/               # business logic for each module
    ├── utils/auditLogger.js       # central audit logging
    └── public/                    # front end: index.html, app.js, styles.css
```

---

## 👤 Author

**Roshail Ahmad**, BS Software Engineering, FAST NUCES Islamabad
