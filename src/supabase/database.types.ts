export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Database = {
  public: {
    Tables: {
      blocks: {
        Row: {
          chain_id: number;
          height: number;
          id: number;
          time: string | null;
        };
        Insert: {
          chain_id: number;
          height: number;
          id?: never;
          time?: string | null;
        };
        Update: {
          chain_id?: number;
          height?: number;
          id?: never;
          time?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "blocks_chain_id_fkey";
            columns: ["chain_id"];
            isOneToOne: false;
            referencedRelation: "chains";
            referencedColumns: ["id"];
          },
        ];
      };
      chains: {
        Row: {
          id: number;
          name: string;
        };
        Insert: {
          id?: number;
          name: string;
        };
        Update: {
          id?: number;
          name?: string;
        };
        Relationships: [];
      };
      slashing_events: {
        Row: {
          address: string;
          block_height: number;
          chain_id: number;
          id: number;
          power: number;
          reason: string;
        };
        Insert: {
          address: string;
          block_height: number;
          chain_id: number;
          id?: number;
          power: number;
          reason: string;
        };
        Update: {
          address?: string;
          block_height?: number;
          chain_id?: number;
          id?: number;
          power?: number;
          reason?: string;
        };
        Relationships: [
          {
            foreignKeyName: "slashing_events_address_fkey";
            columns: ["address"];
            isOneToOne: false;
            referencedRelation: "validators";
            referencedColumns: ["valcons_address"];
          },
          {
            foreignKeyName: "slashing_events_chain_id_block_height_fkey";
            columns: ["chain_id", "block_height"];
            isOneToOne: false;
            referencedRelation: "blocks";
            referencedColumns: ["chain_id", "height"];
          },
          {
            foreignKeyName: "slashing_events_chain_id_fkey";
            columns: ["chain_id"];
            isOneToOne: false;
            referencedRelation: "chains";
            referencedColumns: ["id"];
          },
        ];
      };
      sync_statuses: {
        Row: {
          block_height: number;
          chain_id: number;
          id: number;
        };
        Insert: {
          block_height: number;
          chain_id: number;
          id?: number;
        };
        Update: {
          block_height?: number;
          chain_id?: number;
          id?: number;
        };
        Relationships: [
          {
            foreignKeyName: "sync_statuses_chain_id_fkey";
            columns: ["chain_id"];
            isOneToOne: true;
            referencedRelation: "chains";
            referencedColumns: ["id"];
          },
        ];
      };
      validators: {
        Row: {
          account_address: string;
          chain_id: number;
          consensus_pubkey: string;
          id: number;
          moniker: string;
          valcons_address: string | null;
          valoper_address: string;
        };
        Insert: {
          account_address?: string;
          chain_id: number;
          consensus_pubkey?: string;
          id?: never;
          moniker?: string;
          valcons_address?: string | null;
          valoper_address?: string;
        };
        Update: {
          account_address?: string;
          chain_id?: number;
          consensus_pubkey?: string;
          id?: never;
          moniker?: string;
          valcons_address?: string | null;
          valoper_address?: string;
        };
        Relationships: [
          {
            foreignKeyName: "validators_chain_id_fkey";
            columns: ["chain_id"];
            isOneToOne: false;
            referencedRelation: "chains";
            referencedColumns: ["id"];
          },
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      claim_chain_work: { Args: { p_request: Json }; Returns: Json };
      commit_work_window: { Args: { p_request: Json }; Returns: Json };
      open_work_window: { Args: { p_request: Json }; Returns: Json };
      read_chain_work: { Args: { p_chain_id: number }; Returns: Json };
      read_window_evidence: {
        Args: { p_after_key?: string; p_limit?: number; p_window_id: string };
        Returns: Json;
      };
      read_window_receipt: { Args: { p_window_id: string }; Returns: Json };
      release_chain_work: { Args: { p_request: Json }; Returns: Json };
      renew_chain_work: { Args: { p_request: Json }; Returns: Json };
      subdivide_work_window: { Args: { p_request: Json }; Returns: Json };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<
  keyof Database,
  "public"
>];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
      DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] &
      DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R;
    }
    ? R
    : never
  : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I;
    }
    ? I
    : never
  : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U;
    }
    ? U
    : never
  : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never;

export const Constants = {
  public: {
    Enums: {},
  },
} as const;
