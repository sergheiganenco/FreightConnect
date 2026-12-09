import React from "react";
import { Badge, List, ListItemButton, ListItemIcon, ListItemText } from "@mui/material";
import { surface, text as T } from '../../../../theme/tokens';
import DashboardIcon from "@mui/icons-material/Dashboard";
import ListAltIcon from "@mui/icons-material/ListAlt";
import PeopleAltIcon from "@mui/icons-material/PeopleAlt";
import AccountBoxIcon from "@mui/icons-material/AccountBox";
import BusinessIcon from "@mui/icons-material/Business";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import VerifiedUserIcon from "@mui/icons-material/VerifiedUser";
import AccountBalanceIcon from "@mui/icons-material/AccountBalance";
import FactCheckIcon from "@mui/icons-material/FactCheck";
import RequestQuoteIcon from "@mui/icons-material/RequestQuote";
import GavelIcon from "@mui/icons-material/Gavel";
import ChatIcon from "@mui/icons-material/Chat";
import { useChatContext } from '../../../../components/chat/ChatProvider';

function ChatNavItem() {
  const unread = useChatContext()?.totalUnread || 0;
  return (
    <Badge badgeContent={unread || null} color="error" max={9}>
      <ChatIcon />
    </Badge>
  );
}

const NAV = [
  { key: "overview",       icon: <DashboardIcon />,    label: "Overview" },
  { key: "ops-desk",       icon: <FactCheckIcon />,     label: "Operations Desk" },
  { key: "loads",          icon: <ListAltIcon />,       label: "All Loads" },
  { key: "users",          icon: <PeopleAltIcon />,     label: "Users" },
  { key: "companies",      icon: <BusinessIcon />,      label: "Companies" },
  { key: "verifications",  icon: <VerifiedUserIcon />,  label: "Verifications" },
  { key: "exceptions",     icon: <WarningAmberIcon />,  label: "Exceptions" },
  { key: "claims",         icon: <GavelIcon />,         label: "Claims" },
  { key: "ledger",         icon: <AccountBalanceIcon />, label: "Ledger" },
  { key: "review-queue",   icon: <FactCheckIcon />,     label: "Review Queue" },
  { key: "factoring",      icon: <RequestQuoteIcon />,  label: "Factoring" },
  { key: "chat",           icon: <ChatNavItem />,       label: "Messages" },
  { key: "profile",        icon: <AccountBoxIcon />,    label: "Profile" },
];

export default function SideNav({ current, collapsed, onSelect }) {
  return (
    <List sx={{ pt: 0 }}>
      {NAV.map(item => (
        <ListItemButton
          key={item.key}
          selected={current === item.key}
          sx={{
            my: 0.7,
            borderRadius: 3,
            minHeight: 44,
            px: collapsed ? 1 : 2,
            bgcolor: current === item.key ? surface.pinkTint : "transparent",
          }}
          onClick={() => onSelect(item.key)}
        >
          <ListItemIcon sx={{ color: T.primary, minWidth: 40 }}>{item.icon}</ListItemIcon>
          {!collapsed && (
            <ListItemText
              primary={item.label}
              primaryTypographyProps={{ fontWeight: 700, fontSize: "1.05em" }}
            />
          )}
        </ListItemButton>
      ))}
    </List>
  );
}
