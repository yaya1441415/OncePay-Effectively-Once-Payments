# Load with:  . .\scripts\env.ps1
$STACK  = 'payments-dev'
$REGION = 'ca-central-1'
$env:AWS_REGION = $REGION

# ---- Stack outputs
$outputs = (aws cloudformation describe-stacks --stack-name $STACK --region $REGION --output json |
    ConvertFrom-Json).Stacks[0].Outputs
function Get-Out($key) { ($outputs | Where-Object { $_.OutputKey -eq $key }).OutputValue }

# ---- Any stack resource by its logical name
function StackRes($id) {
  aws cloudformation describe-stack-resource --region $REGION --stack-name $STACK `
    --logical-resource-id $id --query StackResourceDetail.PhysicalResourceId --output text
}

# ---- PowerShell variables (for the aws commands you type)
$POOL_ID   = Get-Out 'UserPoolId'
$CLIENT_ID = Get-Out 'UserPoolClientId'
$API       = Get-Out 'ApiUrl'
$TX        = Get-Out 'TransactionsTableName'
$ACCOUNTS  = Get-Out 'AccountsTableName'
$LEDGER    = Get-Out 'LedgerTableName'
$PROCESSED = Get-Out 'ProcessedEventsTableName'
$QUEUE     = Get-Out 'TransactionsQueueUrl'
$DLQ       = StackRes TransactionsDLQ
$PROC      = StackRes ProcessTransactionFunction
$NOTIFYFN  = StackRes NotifyFunction
$AUDITFN   = StackRes AuditFunction
$AUDIT     = StackRes AuditBucket

# ---- Environment variables (for the TypeScript scripts and tests)
$env:API_URL            = $API
$env:CLIENT_ID          = $CLIENT_ID
$env:TRANSACTIONS_TABLE = $TX
$env:ACCOUNTS_TABLE     = $ACCOUNTS
$env:LEDGER_TABLE       = $LEDGER
$env:QUEUE_URL          = $QUEUE
$env:DLQ_URL            = $DLQ

# ---- Test user: asked each time, never saved in a file
$EMAIL  = Read-Host 'Test user email'
$secure = Read-Host 'Test user password' -AsSecureString
$PASS   = [System.Net.NetworkCredential]::new('', $secure).Password
$env:TEST_EMAIL    = $EMAIL
$env:TEST_PASSWORD = $PASS

# ---- The user's id (empty until the user exists)
$SUB = aws cognito-idp admin-get-user --region $REGION --user-pool-id $POOL_ID --username $EMAIL `
  --query "UserAttributes[?Name=='sub'].Value" --output text 2>$null

# ---- Login: stores the tokens in $AUTH
function Login {
  $file = Join-Path $env:TEMP 'auth-params.json'
  @{ USERNAME = $EMAIL; PASSWORD = $PASS } | ConvertTo-Json -Compress | Set-Content -Encoding ascii $file
  $result = aws cognito-idp initiate-auth --region $REGION --auth-flow USER_PASSWORD_AUTH `
    --client-id $CLIENT_ID --auth-parameters "file://$file" --output json | ConvertFrom-Json
  Remove-Item $file
  $global:AUTH = $result.AuthenticationResult.AccessToken
  if ($global:AUTH) { 'Logged in. Token valid for 15 minutes.' } else { 'Login failed.' }
}

"Loaded: API=$API  SUB=$SUB"

//yaya1@example.com
//Yayayaya123?