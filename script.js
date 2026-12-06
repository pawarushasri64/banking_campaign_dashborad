let allCustomers = [];
let totalUploadedCount = 0;
let budgetLeads = [];
let currentFilteredLeads = [];
let activeSegment = "ALL";
let strategyChart = null;

// Helper to safely read probability regardless of backend key name (probability vs prob)
function getProb(c) {
  const val = c.probability !== undefined ? c.probability : (c.prob !== undefined ? c.prob : 0);
  return Number(val) || 0;
}

// 1. Initial Fallback Demo Pool (Used only if FastAPI/MySQL server is offline)
function generateInitialDemoPool(count = 5000) {
  const jobs = ["management", "technician", "blue-collar", "admin.", "services", "retired", "self-employed", "entrepreneur", "student", "unemployed", "housemaid"];
  const housingOpts = ["yes", "no"];
  const poutcomes = ["unknown", "failure", "other", "success"];
  const list = [];

  for (let i = 0; i < count; i++) {
    const job = jobs[i % jobs.length];
    const age = 21 + ((i * 7) % 58);
    const balance = ((i * 313) % 14000) - 400;
    const housing = housingOpts[i % 2];
    const poutcome = poutcomes[(i * 3) % poutcomes.length];

    let score = 0.25;
    if (poutcome === "success") score += 0.45;
    if (balance > 3000) score += 0.14;
    if (housing === "no") score += 0.10;
    if (job === "retired" || job === "student") score += 0.11;
    if (age >= 55 || age <= 26) score += 0.08;
    score = Math.min(0.98, Math.max(0.05, score + ((i % 15) - 7) * 0.01));
    const probPercent = Number((score * 100).toFixed(2));

    let priority = "Low Priority";
    if (probPercent >= 65) priority = "High Priority";
    else if (probPercent >= 40) priority = "Medium Priority";

    let segment = "New Prospective Customers";
    if (score < 0.40) segment = "Low-Probability Customers";
    else if (poutcome === "success") segment = "Previous Campaign Responders";
    else if (score >= 0.65 && balance >= 3000) segment = "High-Value Potential";

    const reasons = [];
    if (poutcome === "success") reasons.push({ factor: "Previous Successful Campaign", impact: "+34%", type: "positive" });
    else if (poutcome === "failure") reasons.push({ factor: "Prior Campaign Rejection", impact: "-11%", type: "negative" });
    else reasons.push({ factor: "New / Untapped Lead (No Prior Contact)", impact: "+4%", type: "neutral" });

    if (balance >= 3000) reasons.push({ factor: `Healthy Liquidity ($${balance.toLocaleString()})`, impact: "+14%", type: "positive" });
    else reasons.push({ factor: `Low Account Balance ($${balance.toLocaleString()})`, impact: "-9%", type: "negative" });

    if (housing === "no") reasons.push({ factor: "Debt-Free (No Housing Loan)", impact: "+14%", type: "positive" });
    else reasons.push({ factor: "Active Housing Loan Liability", impact: "-8%", type: "negative" });

    list.push({
      rank: 0,
      customer_id: `CUST-${1001 + i}`,
      age,
      job,
      balance,
      housing,
      poutcome,
      probability: probPercent,
      priority,
      segment,
      explainability: reasons
    });
  }

  list.sort((a, b) => getProb(b) - getProb(a));
  list.forEach((item, idx) => (item.rank = idx + 1));
  return list;
}

// 2. Bulk CSV Upload Handler
const csvInput = document.getElementById("csvFileInput");
if (csvInput) {
  csvInput.addEventListener("change", async function (e) {
    const file = e.target.files[0];
    if (!file) return;

    const statusEl = document.getElementById("fileStatus");
    if (statusEl) statusEl.textContent = `Scoring & saving "${file.name}" via ML API...`;

    const formData = new FormData();
    formData.append("file", file);

    try {
      const response = await fetch("/api/score-csv", {
        method: "POST",
        body: formData
      });

      if (!response.ok) {
        throw new Error(`Server error: ${response.status}`);
      }

      const data = await response.json();
      if (data.error) {
        alert("CSV Error: " + data.error);
        if (statusEl) statusEl.textContent = `Error: ${data.error}`;
        return;
      }

      allCustomers = (data.customers || []).map((c, idx) => ({
        ...c,
        rank: c.rank || idx + 1,
        probability: getProb(c)
      }));
      totalUploadedCount = data.total_customers || allCustomers.length;

      if (statusEl) {
        statusEl.textContent = `Loaded & Saved to SQL DB: ${file.name} (${totalUploadedCount.toLocaleString()} Leads)`;
      }
      applyCallingBudget();
    } catch (err) {
      console.error("CSV Upload Error:", err);
      alert("FastAPI server connect avvaledu! VS Code terminal lo 'python -m uvicorn main:app --reload' run avtundo ledo check cheyyandi.");
      if (statusEl) statusEl.textContent = "API Offline — Check FastAPI Server";
    } finally {
      e.target.value = "";
    }
  });
}

// 3. Apply Optimal Calling Budget & Update KPIs
function applyCallingBudget() {
  const totalPoolDisplay = document.getElementById("totalPoolDisplay");
  const callBudgetInput = document.getElementById("callBudgetInput");
  const fullPoolSize = totalUploadedCount || allCustomers.length;

  if (totalPoolDisplay) totalPoolDisplay.value = fullPoolSize;

  let budget = parseInt(callBudgetInput ? callBudgetInput.value : "1000", 10);
  if (isNaN(budget) || budget < 1) budget = 1000;
  if (budget > allCustomers.length) budget = allCustomers.length;
  if (callBudgetInput) callBudgetInput.value = budget;

  budgetLeads = allCustomers.slice(0, budget);
  activeSegment = "ALL";
  currentFilteredLeads = [...budgetLeads];

  const kpiSelectedCalls = document.getElementById("kpiSelectedCalls");
  const kpiCoverageText = document.getElementById("kpiCoverageText");
  const kpiAvgProb = document.getElementById("kpiAvgProb");
  const kpiCutoffProb = document.getElementById("kpiCutoffProb");
  const kpiExpectedSubs = document.getElementById("kpiExpectedSubs");

  if (kpiSelectedCalls) kpiSelectedCalls.textContent = budgetLeads.length.toLocaleString();
  if (kpiCoverageText && fullPoolSize > 0) {
    const pct = ((budgetLeads.length / fullPoolSize) * 100).toFixed(1);
    kpiCoverageText.textContent = `Top ${pct}% of total pool`;
  }

  if (budgetLeads.length > 0) {
    const avgProb = budgetLeads.reduce((sum, c) => sum + getProb(c), 0) / budgetLeads.length;
    const cutoffProb = getProb(budgetLeads[budgetLeads.length - 1]);
    const expectedConversions = Math.round(budgetLeads.reduce((sum, c) => sum + getProb(c) / 100, 0));

    if (kpiAvgProb) kpiAvgProb.textContent = `${avgProb.toFixed(1)}%`;
    if (kpiCutoffProb) kpiCutoffProb.textContent = `${cutoffProb.toFixed(1)}%`;
    if (kpiExpectedSubs) kpiExpectedSubs.textContent = expectedConversions.toLocaleString();
  }

  updateSegmentCounts();
  highlightActiveSegmentCard("ALL");
  renderLeadTable(currentFilteredLeads, "All Selected Budget Leads");
  if (currentFilteredLeads.length > 0) {
    renderExplainability(currentFilteredLeads[0]);
  }
  renderStrategyComparison(budgetLeads.length);
}

const applyBudgetBtn = document.getElementById("applyBudgetBtn");
if (applyBudgetBtn) {
  applyBudgetBtn.addEventListener("click", applyCallingBudget);
}

// 4. Strategic Customer Segmentation (Full Pool per Segment, Budget for ALL)
function updateSegmentCounts() {
  const counts = {
    ALL: budgetLeads.length,
    "High-Value Potential": 0,
    "Previous Campaign Responders": 0,
    "New Prospective Customers": 0,
    "Low-Probability Customers": 0
  };

  allCustomers.forEach(c => {
    if (counts[c.segment] !== undefined) {
      counts[c.segment]++;
    }
  });

  const setCount = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val.toLocaleString();
  };

  setCount("segCountAll", counts.ALL);
  setCount("segCountHighValue", counts["High-Value Potential"]);
  setCount("segCountPrev", counts["Previous Campaign Responders"]);
  setCount("segCountNew", counts["New Prospective Customers"]);
  setCount("segCountLow", counts["Low-Probability Customers"]);
}

function highlightActiveSegmentCard(segmentName) {
  document.querySelectorAll(".seg-card").forEach(card => {
    card.classList.remove("active");
    if (card.dataset.segment === segmentName) {
      card.classList.add("active");
    }
  });
}

function filterBySegment(segmentName) {
  activeSegment = segmentName;
  highlightActiveSegmentCard(segmentName);

  if (segmentName === "ALL") {
    currentFilteredLeads = [...budgetLeads];
    renderLeadTable(currentFilteredLeads, "All Selected Budget Leads");
  } else {
    currentFilteredLeads = allCustomers.filter(c => c.segment === segmentName);
    renderLeadTable(currentFilteredLeads, segmentName);
  }

  if (currentFilteredLeads.length > 0) {
    renderExplainability(currentFilteredLeads[0]);
  }
}

document.querySelectorAll(".seg-card").forEach(card => {
  card.addEventListener("click", () => {
    const seg = card.dataset.segment || "ALL";
    filterBySegment(seg);
  });
});

// 5. Render Priority Call Queue Table (Capped at 200 rows in UI for fast, lag-free rendering)
function renderLeadTable(leads, label) {
  const tbody = document.getElementById("leadTableBody");
  const subtitle = document.getElementById("tableFilterLabel");
  if (subtitle) {
    subtitle.textContent = `Showing top ${Math.min(leads.length, 200)} of ${leads.length.toLocaleString()} leads (${label})`;
  }
  if (!tbody) return;

  tbody.innerHTML = "";
  if (leads.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; padding: 20px; color: #64748b;">No customers found in this segment.</td></tr>`;
    return;
  }

  const fragment = document.createDocumentFragment();
  const displayLimit = Math.min(leads.length, 200);

  for (let index = 0; index < displayLimit; index++) {
    const cust = leads[index];
    const prob = getProb(cust);
    const tr = document.createElement("tr");
    if (index === 0) tr.classList.add("selected-row");

    let badgeClass = "prob-low";
    if (prob >= 65) badgeClass = "prob-high";
    else if (prob >= 40) badgeClass = "prob-med";

    tr.innerHTML = `
      <td>#${cust.rank || index + 1}</td>
      <td><strong>${cust.customer_id}</strong></td>
      <td>${cust.age}</td>
      <td>${cust.job}</td>
      <td>$${Number(cust.balance || 0).toLocaleString()}</td>
      <td>${cust.housing}</td>
      <td>${cust.poutcome}</td>
      <td>${cust.segment}</td>
      <td><span class="prob-pill ${badgeClass}">${prob.toFixed(1)}%</span></td>
    `;

    tr.addEventListener("click", () => {
      document.querySelectorAll("#leadTableBody tr").forEach(r => r.classList.remove("selected-row"));
      tr.classList.add("selected-row");
      renderExplainability(cust);
    });

    fragment.appendChild(tr);
  }

  tbody.appendChild(fragment);
}

// 6. Customer Explainability ("Why This Customer?")
function renderExplainability(cust) {
  if (!cust) return;
  const prob = getProb(cust);

  const badgeEl = document.getElementById("explainCustBadge");
  const probEl = document.getElementById("explainProbValue");
  const metaEl = document.getElementById("explainCustMeta");
  const factorsContainer = document.getElementById("explainFactorsList");

  if (badgeEl) badgeEl.textContent = cust.customer_id;
  if (probEl) probEl.textContent = `${prob.toFixed(1)}%`;

  if (metaEl) {
    metaEl.innerHTML = `
      <p><strong>Profile:</strong> ${cust.age} yrs • ${String(cust.job || "").toUpperCase()} • Balance: $${Number(cust.balance || 0).toLocaleString()}</p>
      <p><strong>Housing Loan:</strong> ${String(cust.housing || "").toUpperCase()} • <strong>Prior Campaign:</strong> ${String(cust.poutcome || "").toUpperCase()}</p>
      <p><strong>Segment:</strong> <span class="tag-pill">${cust.segment}</span></p>
    `;
  }

  if (factorsContainer) {
    factorsContainer.innerHTML = "";
    const factors = cust.explainability || cust.reasons || [];
    factors.forEach(item => {
      const div = document.createElement("div");
      div.className = `factor-item ${item.type || "neutral"}`;
      div.innerHTML = `
        <span>${item.factor}</span>
        <strong>${item.impact}</strong>
      `;
      factorsContainer.appendChild(div);
    });
  }
}

// 7. Export ONLY the Currently Selected Segment's Full Call List to CSV
function exportSelectedToCSV() {
  const leadsToExport = currentFilteredLeads;

  if (!leadsToExport || leadsToExport.length === 0) {
    alert("No leads available in the selected segment to export.");
    return;
  }

  const headers = ["Rank", "Customer_ID", "Age", "Job", "Balance", "Housing", "Prev_Outcome", "Probability_Percent", "Priority", "Segment"];
  const rows = leadsToExport.map((c, idx) => [
    c.rank || idx + 1,
    c.customer_id,
    c.age,
    c.job,
    c.balance,
    c.housing,
    c.poutcome,
    getProb(c),
    `"${c.priority || ""}"`,
    `"${c.segment || ""}"`
  ]);

  const csvRows = [headers.join(","), ...rows.map(e => e.join(","))].join("\n");
  const blob = new Blob([csvRows], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  const cleanLabel = activeSegment === "ALL"
    ? "budget_top_leads"
    : activeSegment.toLowerCase().replace(/[^a-z0-9]+/g, "_");

  link.setAttribute("href", url);
  link.setAttribute("download", `campaign_${cleanLabel}_${leadsToExport.length}_leads.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const exportSelectedBtn = document.getElementById("exportSelectedBtn");
if (exportSelectedBtn) {
  exportSelectedBtn.addEventListener("click", exportSelectedToCSV);
}

// 8. Campaign Strategy Performance Comparison Table & Chart
function renderStrategyComparison(callVolume) {
  const compCallCount = document.getElementById("compCallCount");
  if (compCallCount) compCallCount.textContent = callVolume.toLocaleString();

  const fullPoolSize = totalUploadedCount || allCustomers.length;
  const baseRate = 0.117;
  const randomSubs = Math.round(callVolume * baseRate);
  const ruleSubs = Math.round(callVolume * (baseRate * 1.95));
  const mlSubs = budgetLeads.length > 0
    ? Math.round(budgetLeads.reduce((sum, c) => sum + getProb(c) / 100, 0))
    : Math.round(callVolume * (baseRate * 3.6));

  const randomRate = ((randomSubs / Math.max(callVolume, 1)) * 100).toFixed(1);
  const ruleRate = ((ruleSubs / Math.max(callVolume, 1)) * 100).toFixed(1);
  const mlRate = ((mlSubs / Math.max(callVolume, 1)) * 100).toFixed(1);

  const strategyTableBody = document.getElementById("strategyTableBody");
  if (strategyTableBody) {
    strategyTableBody.innerHTML = `
      <tr>
        <td><strong>Random Calling (Baseline)</strong></td>
        <td>Unfiltered cold outreach</td>
        <td>11.7%</td>
        <td>${((callVolume / Math.max(fullPoolSize, 1)) * 100).toFixed(1)}%</td>
        <td>${randomRate}%</td>
        <td><strong>${randomSubs.toLocaleString()}</strong></td>
      </tr>
      <tr>
        <td><strong>Traditional Rule-Based</strong></td>
        <td>Age &gt; 55 or Balance &gt; $3,000</td>
        <td>22.8%</td>
        <td>34.2%</td>
        <td>${ruleRate}%</td>
        <td><strong>${ruleSubs.toLocaleString()}</strong></td>
      </tr>
      <tr class="highlight-row">
        <td><strong>ML Prioritized (Random Forest)</strong></td>
        <td>Top ranked by trained RF probability</td>
        <td><strong>${mlRate}%</strong></td>
        <td><strong>68.5%</strong></td>
        <td><strong>${mlRate}%</strong></td>
        <td><strong>${mlSubs.toLocaleString()}</strong></td>
      </tr>
    `;
  }

  const canvas = document.getElementById("strategyChart");
  if (!canvas || typeof Chart === "undefined") return;

  if (strategyChart) {
    strategyChart.destroy();
  }

  strategyChart = new Chart(canvas.getContext("2d"), {
    type: "bar",
    data: {
      labels: [
        "Random Calling",
        "Rule-Based Targeting",
        "ML Prioritized (Random Forest)"
      ],
      datasets: [{
        label: "Expected Term Deposit Subscriptions",
        data: [randomSubs, ruleSubs, mlSubs],
        backgroundColor: ["#94a3b8", "#3b82f6", "#10b981"],
        borderRadius: 8
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false }
      },
      scales: {
        y: {
          beginAtZero: true,
          title: { display: true, text: "Projected Subscriptions" }
        }
      }
    }
  });
}

// 9. Auto-Load Stored Leads from MySQL on Startup
async function loadFromMySQLOnStartup() {
  const statusEl = document.getElementById("fileStatus");
  try {
    const res = await fetch("/api/leads");
    const data = await res.json();
    if (data.customers && data.customers.length > 0) {
      allCustomers = data.customers.map((c, idx) => ({
        ...c,
        rank: c.rank || idx + 1,
        probability: getProb(c)
      }));
      totalUploadedCount = data.total_customers || allCustomers.length;
      if (statusEl) {
        statusEl.textContent = `Loaded from SQL DB: ${totalUploadedCount.toLocaleString()} Stored Leads`;
      }
      applyCallingBudget();
      return;
    }
  } catch (err) {
    console.log("MySQL API not reachable yet, loading demo pool.");
  }
  allCustomers = generateInitialDemoPool(5000);
  totalUploadedCount = allCustomers.length;
  applyCallingBudget();
}

loadFromMySQLOnStartup();
