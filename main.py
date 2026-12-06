from fastapi import FastAPI, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel
from typing import List
import pandas as pd
import numpy as np
import joblib
import sqlite3
import json
import io

app = FastAPI(title="Campaign Manager ML + SQL API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# 1. SQLite Database Connection & Auto-Table Setup
def get_db_connection():
    conn = sqlite3.connect("bank_campaign.db", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS campaign_leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id TEXT,
            age INTEGER,
            job TEXT,
            balance REAL,
            housing TEXT,
            poutcome TEXT,
            probability REAL,
            priority TEXT,
            segment TEXT,
            explainability_json TEXT
        )
    """)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS selected_campaign_leads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id TEXT,
            age INTEGER,
            job TEXT,
            balance REAL,
            housing TEXT,
            poutcome TEXT,
            probability REAL,
            priority TEXT,
            segment TEXT
        )
    """)
    conn.commit()
    cursor.close()
    conn.close()

init_db()

# 2. Load Trained Random Forest Model
artifacts = joblib.load("model_artifacts.pkl")
model = artifacts["model"]
scaler = artifacts["scaler"]
numeric_features = artifacts["numeric_features"]
encoded_columns = artifacts["encoded_columns"]
selected_features = artifacts["selected_features"]


def generate_explainability(row):
    reasons = []
    if row["poutcome"] == "success":
        reasons.append({"factor": "Previous Successful Campaign", "impact": "+34%", "type": "positive"})
    elif row["poutcome"] == "failure":
        reasons.append({"factor": "Prior Campaign Rejection", "impact": "-11%", "type": "negative"})
    else:
        reasons.append({"factor": "New / Untapped Lead (No Prior Contact)", "impact": "+4%", "type": "neutral"})

    if row["balance"] >= 10000:
        reasons.append({"factor": f"High Account Balance (${row['balance']:,.0f})", "impact": "+22%", "type": "positive"})
    elif row["balance"] >= 2500:
        reasons.append({"factor": f"Healthy Liquidity (${row['balance']:,.0f})", "impact": "+10%", "type": "positive"})
    else:
        reasons.append({"factor": f"Low Account Balance (${row['balance']:,.0f})", "impact": "-9%", "type": "negative"})

    if row["housing"] == "no":
        reasons.append({"factor": "Debt-Free (No Housing Loan)", "impact": "+14%", "type": "positive"})
    else:
        reasons.append({"factor": "Active Housing Loan Liability", "impact": "-8%", "type": "negative"})

    if row["job"] in ["retired", "student", "management"]:
        reasons.append({"factor": f"High-Propensity Segment ({row['job'].title()})", "impact": "+12%", "type": "positive"})
    if row["age"] >= 55 or row["age"] <= 26:
        reasons.append({"factor": f"Prime Term-Deposit Age Bracket ({row['age']} yrs)", "impact": "+9%", "type": "positive"})

    return reasons


def assign_priority(prob_percent):
    if prob_percent >= 65.0:
        return "High Priority"
    elif prob_percent >= 40.0:
        return "Medium Priority"
    else:
        return "Low Priority"


def assign_segment(row, prob):
    if prob < 0.40:
        return "Low-Probability Customers"
    elif row["poutcome"] == "success":
        return "Previous Campaign Responders"
    elif prob >= 0.65 and row["balance"] >= 3000:
        return "High-Value Potential"
    else:
        return "New Prospective Customers"


@app.post("/api/score-csv")
async def score_csv(file: UploadFile = File(...)):
    contents = await file.read()
    sep = ";" if b";" in contents[:500] else ","
    df = pd.read_csv(io.BytesIO(contents), sep=sep)

    df_clean = df.copy()
    for col in selected_features:
        if col not in df_clean.columns:
            return {"error": f"Missing required column: {col}"}

    df_clean = df_clean[selected_features].dropna().reset_index(drop=True)
    df_clean["customer_id"] = [f"CUST-{1001 + i}" for i in range(len(df_clean))]

    X_input = pd.get_dummies(df_clean[selected_features]).reindex(columns=encoded_columns, fill_value=0)
    X_input[numeric_features] = scaler.transform(X_input[numeric_features])

    probs = model.predict_proba(X_input)[:, 1]
    df_clean["probability"] = np.round(probs * 100, 2)
    df_clean = df_clean.sort_values(by="probability", ascending=False).reset_index(drop=True)

    records = []
    db_rows = []

    for idx, row in df_clean.iterrows():
        prob_percent = float(row["probability"])
        prob_decimal = prob_percent / 100.0
        prio = assign_priority(prob_percent)
        seg = assign_segment(row, prob_decimal)
        exp_list = generate_explainability(row)

        records.append({
            "rank": idx + 1,
            "customer_id": row["customer_id"],
            "age": int(row["age"]),
            "job": str(row["job"]),
            "balance": float(row["balance"]),
            "housing": str(row["housing"]),
            "poutcome": str(row["poutcome"]),
            "probability": prob_percent,
            "priority": prio,
            "segment": seg,
            "explainability": exp_list
        })

        db_rows.append((
            row["customer_id"], int(row["age"]), str(row["job"]), float(row["balance"]),
            str(row["housing"]), str(row["poutcome"]), prob_percent, prio, seg, json.dumps(exp_list)
        ))

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM campaign_leads")
    insert_query = """
        INSERT INTO campaign_leads
        (customer_id, age, job, balance, housing, poutcome, probability, priority, segment, explainability_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """
    cursor.executemany(insert_query, db_rows)
    conn.commit()
    cursor.close()
    conn.close()

    return {
        "total_customers": len(records),
        "saved_to_db": True,
        "customers": records
    }


@app.get("/api/leads")
def get_leads_from_db():
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM campaign_leads ORDER BY probability DESC")
    rows = cursor.fetchall()
    cursor.close()
    conn.close()

    records = []
    for idx, r in enumerate(rows):
        records.append({
            "rank": idx + 1,
            "customer_id": r["customer_id"],
            "age": r["age"],
            "job": r["job"],
            "balance": r["balance"],
            "housing": r["housing"],
            "poutcome": r["poutcome"],
            "probability": r["probability"],
            "priority": r["priority"],
            "segment": r["segment"],
            "explainability": json.loads(r["explainability_json"])
        })

    return {
        "total_customers": len(records),
        "customers": records
    }


class LeadItem(BaseModel):
    customer_id: str
    age: int
    job: str
    balance: float
    housing: str
    poutcome: str
    probability: float
    priority: str
    segment: str


@app.post("/api/save-selected-leads")
def save_selected_leads(leads: List[LeadItem]):
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM selected_campaign_leads")
    query = """
        INSERT INTO selected_campaign_leads 
        (customer_id, age, job, balance, housing, poutcome, probability, priority, segment)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    """
    rows = [
        (l.customer_id, l.age, l.job, l.balance, l.housing, l.poutcome, l.probability, l.priority, l.segment)
        for l in leads
    ]
    cursor.executemany(query, rows)
    conn.commit()
    cursor.close()
    conn.close()
    return {"saved": len(rows)}


# 3. Serve Frontend Dashboard directly on Render
@app.get("/")
def serve_home():
    return FileResponse("index.html")

app.mount("/", StaticFiles(directory="."), name="static")